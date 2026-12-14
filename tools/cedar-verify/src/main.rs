// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

//! Symbolic invariant verifier for ATF Cedar policy sets (WS-12).
//!
//! Reads one `atf-cedar-verify-job/1` document (JSON) on stdin and writes one
//! `atf-cedar-verify-report/1` document (JSON) on stdout. The job describes
//! Cedar policy sets and checks over them; every check is discharged with the
//! Cedar symbolic compiler (`cedar-policy-symcc`) over an SMT solver, so a
//! `holds` verdict covers *all* requests expressible in the schema, not a
//! sample. The verifier itself knows only Cedar primitives (always-allows,
//! always-denies, never-errors, implies, equivalent, disjoint); all ATF
//! semantics are encoded into the job by `apps/runtime` (see
//! `src/graph/cedar/smt-invariants.ts`).
//!
//! Every counterexample the solver produces is re-checked concretely with the
//! real Cedar `Authorizer` before it is reported as `violated`. A
//! counterexample that the concrete evaluator does not confirm is reported as
//! `error`, never as `violated` — the tool fails closed.
//!
//! Exit codes: `0` whenever a report was produced (even with `violated`
//! results — the caller maps verdicts to its own exit codes), `2` for internal
//! errors (malformed job, Cedar SDK version mismatch, solver cannot start);
//! the reason goes to stderr.
//!
//! The SMT solver is started from `ATF_CEDAR_VERIFY_SOLVER` (a command line,
//! e.g. `z3 -in`); the default is `cvc5 --lang smt --tlimit=60000`.

use cedar_policy::{
    get_lang_version, get_sdk_version, Authorizer, Decision, Policy, PolicyId, PolicySet, Schema,
};
use cedar_policy_symcc::solver::LocalSolver;
use cedar_policy_symcc::{
    CedarSymCompiler, CompiledPolicy, CompiledPolicySet, CompiledSchema, Env,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::process::ExitCode;
use std::str::FromStr;
use tokio::process::Command;

/// Job format this verifier understands; must match `SMT_VERIFY_JOB_FORMAT`
/// in `apps/runtime/src/graph/cedar/smt-invariants.ts`.
const JOB_FORMAT: &str = "atf-cedar-verify-job/1";
/// Report format emitted on stdout; must match `SMT_VERIFY_REPORT_FORMAT`.
const REPORT_FORMAT: &str = "atf-cedar-verify-report/1";
/// Default solver command when `ATF_CEDAR_VERIFY_SOLVER` is unset. Matches
/// `LocalSolver::cvc5()` (cvc5 in SMT-LIB mode, 60 s wall time per query).
const DEFAULT_SOLVER: &str = "cvc5 --lang smt --tlimit=60000";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Job {
    format: String,
    cedar: CedarVersions,
    #[serde(rename = "policyHash")]
    _policy_hash: String,
    #[serde(rename = "baselineHash")]
    _baseline_hash: Option<String>,
    schema: SchemaInput,
    sets: BTreeMap<String, BTreeMap<String, String>>,
    checks: Vec<Check>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CedarVersions {
    sdk: String,
    lang: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SchemaInput {
    /// The JSON form is informational; the verifier parses the Cedar text.
    #[serde(rename = "json")]
    _json: Value,
    text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    id: String,
    invariant: String,
    kind: CheckKind,
    #[serde(default)]
    set: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    left: Option<String>,
    #[serde(default)]
    right: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum CheckKind {
    AlwaysAllows,
    AlwaysDenies,
    NeverErrors,
    Implies,
    Equivalent,
    Disjoint,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    format: String,
    solver: String,
    results: Vec<CheckResult>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckResult {
    id: String,
    invariant: String,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    counterexample: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Holds,
    Violated,
    Error,
}

fn holds(check: &Check) -> CheckResult {
    CheckResult {
        id: check.id.clone(),
        invariant: check.invariant.clone(),
        status: Status::Holds,
        counterexample: None,
        message: None,
    }
}

fn violated(check: &Check, counterexample: Value, message: String) -> CheckResult {
    CheckResult {
        id: check.id.clone(),
        invariant: check.invariant.clone(),
        status: Status::Violated,
        counterexample: Some(counterexample),
        message: Some(message),
    }
}

fn errored(check: &Check, message: String) -> CheckResult {
    CheckResult {
        id: check.id.clone(),
        invariant: check.invariant.clone(),
        status: Status::Error,
        counterexample: None,
        message: Some(message),
    }
}

/// Split the solver command line into program and arguments. Quoting is not
/// supported; the command is whitespace-separated by design (CI sets
/// `ATF_CEDAR_VERIFY_SOLVER="z3 -in"` or relies on the cvc5 default).
fn parse_solver(command: &str) -> Result<(String, Vec<String>), String> {
    let mut parts = command.split_whitespace();
    let program = parts
        .next()
        .ok_or_else(|| format!("solver command `{command}` is empty"))?;
    Ok((program.to_string(), parts.map(str::to_string).collect()))
}

/// Fail closed when the job was encoded for a different Cedar than this
/// binary was built against: the symbolic semantics must match the runtime's
/// `@cedar-policy/cedar-wasm` version exactly (ADR 0067).
fn check_versions(cedar: &CedarVersions) -> Result<(), String> {
    let sdk = get_sdk_version().to_string();
    if cedar.sdk != sdk {
        return Err(format!(
            "job was encoded for Cedar SDK {}, but this verifier is built against Cedar SDK {sdk}",
            cedar.sdk
        ));
    }
    let lang = get_lang_version();
    let lang_major_minor = format!("{}.{}", lang.major, lang.minor);
    if cedar.lang != lang_major_minor {
        return Err(format!(
            "job was encoded for Cedar language {}, but this verifier is built against Cedar language {lang_major_minor}",
            cedar.lang
        ));
    }
    Ok(())
}

fn decision_str(decision: Decision) -> &'static str {
    match decision {
        Decision::Allow => "allow",
        Decision::Deny => "deny",
    }
}

/// Serialise a solver counterexample (a concrete request plus the entities
/// that make it satisfy the negated invariant) together with the concrete
/// Cedar decisions for the sets involved in the check.
fn counterexample_json(env: &Env, decisions: &[(&str, Decision)]) -> Result<Value, String> {
    let mut request = Map::new();
    if let Some(principal) = env.request.principal() {
        request.insert(
            "principal".to_string(),
            Value::String(principal.to_string()),
        );
    }
    if let Some(action) = env.request.action() {
        request.insert("action".to_string(), Value::String(action.to_string()));
    }
    if let Some(resource) = env.request.resource() {
        request.insert("resource".to_string(), Value::String(resource.to_string()));
    }
    let context = match env.request.context() {
        Some(context) => context
            .to_json_value()
            .map_err(|e| format!("cannot serialise counterexample context: {e}"))?,
        None => Value::Object(Map::new()),
    };
    request.insert("context".to_string(), context);
    let entities = env
        .entities
        .to_json_value()
        .map_err(|e| format!("cannot serialise counterexample entities: {e}"))?;
    let mut decision_map = Map::new();
    for (name, decision) in decisions {
        decision_map.insert(
            (*name).to_string(),
            Value::String(decision_str(*decision).to_string()),
        );
    }
    let mut root = Map::new();
    root.insert("request".to_string(), Value::Object(request));
    root.insert("entities".to_string(), entities);
    root.insert("decisions".to_string(), Value::Object(decision_map));
    Ok(Value::Object(root))
}

#[tokio::main]
async fn main() -> ExitCode {
    let mut input = String::new();
    if let Err(err) = std::io::stdin().read_to_string(&mut input) {
        eprintln!("cedar-verify: cannot read stdin: {err}");
        return ExitCode::from(2);
    }
    match run(&input).await {
        Ok(report) => match serde_json::to_string(&report) {
            Ok(text) => {
                println!("{text}");
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("cedar-verify: cannot serialise report: {err}");
                ExitCode::from(2)
            }
        },
        Err(message) => {
            eprintln!("cedar-verify: {message}");
            ExitCode::from(2)
        }
    }
}

async fn run(input: &str) -> Result<Report, String> {
    let job: Job = serde_json::from_str(input).map_err(|e| format!("invalid verify job: {e}"))?;
    if job.format != JOB_FORMAT {
        return Err(format!(
            "unsupported job format `{}` (expected `{JOB_FORMAT}`)",
            job.format
        ));
    }
    check_versions(&job.cedar)?;

    let (schema, _warnings) = Schema::from_cedarschema_str(&job.schema.text)
        .map_err(|e| format!("cannot parse schema: {e}"))?;

    let mut sets: HashMap<&str, PolicySet> = HashMap::new();
    for (name, policies) in &job.sets {
        // Parse every policy on its own with the job's policy id as the
        // explicit `PolicyId`: Cedar's text parser ignores `@id(...)`
        // annotations for identity (it generates `policy0`, `policy1`, ...),
        // so batch-parsing the joined text would lose the ids the checks and
        // counterexamples refer to.
        let mut set = PolicySet::new();
        for (id_text, policy_text) in policies {
            let id = PolicyId::from_str(id_text)
                .map_err(|e| format!("set `{name}`: invalid policy id `{id_text}`: {e}"))?;
            let policy = Policy::parse(Some(id), policy_text)
                .map_err(|e| format!("set `{name}`, policy `{id_text}`: {e}"))?;
            set.add(policy)
                .map_err(|e| format!("set `{name}`, policy `{id_text}`: {e}"))?;
        }
        let parsed: HashSet<String> = set.policies().map(|p| p.id().to_string()).collect();
        let expected: HashSet<String> = policies.keys().cloned().collect();
        if parsed != expected {
            let mut parsed_list: Vec<&str> = parsed.iter().map(String::as_str).collect();
            let mut expected_list: Vec<&str> = expected.iter().map(String::as_str).collect();
            parsed_list.sort_unstable();
            expected_list.sort_unstable();
            return Err(format!(
                "set `{name}`: the parsed policy ids {parsed_list:?} do not match the job's policy ids {expected_list:?}"
            ));
        }
        sets.insert(name, set);
    }

    let solver_command =
        std::env::var("ATF_CEDAR_VERIFY_SOLVER").unwrap_or_else(|_| DEFAULT_SOLVER.to_string());
    let (program, args) = parse_solver(&solver_command)?;
    let mut cmd = Command::new(&program);
    cmd.args(&args);
    let solver = LocalSolver::from_command(&mut cmd)
        .map_err(|e| format!("cannot start solver `{solver_command}`: {e}"))?;
    let mut compiler = CedarSymCompiler::new(solver)
        .map_err(|e| format!("cannot initialise the symbolic compiler: {e}"))?;
    let compiled_schema = CompiledSchema::new(&schema)
        .map_err(|e| format!("cannot compile the schema symbolically: {e}"))?;
    let envs: Vec<_> = schema.request_envs().collect();

    let mut results = Vec::with_capacity(job.checks.len());
    for check in &job.checks {
        results.push(run_check(&mut compiler, &compiled_schema, &envs, &sets, check).await);
    }
    Ok(Report {
        format: REPORT_FORMAT.to_string(),
        solver: solver_command,
        results,
    })
}

/// Resolve a set operand of a check by name.
fn operand<'a>(
    sets: &'a HashMap<&str, PolicySet>,
    name: &Option<String>,
    what: &str,
    check_id: &str,
) -> Result<&'a PolicySet, String> {
    let name = name
        .as_deref()
        .ok_or_else(|| format!("check `{check_id}`: missing {what} set"))?;
    sets.get(name)
        .ok_or_else(|| format!("check `{check_id}`: unknown set `{name}`"))
}

async fn run_check(
    compiler: &mut CedarSymCompiler<LocalSolver>,
    compiled_schema: &CompiledSchema,
    envs: &[cedar_policy::RequestEnv],
    sets: &HashMap<&str, PolicySet>,
    check: &Check,
) -> CheckResult {
    match dispatch(compiler, compiled_schema, envs, sets, check).await {
        Ok(result) => result,
        Err(message) => errored(check, message),
    }
}

/// Run one check over every request environment the schema allows. A check
/// holds only if no request environment yields a solver counterexample; the
/// first confirmed counterexample (in any environment) is reported.
async fn dispatch(
    compiler: &mut CedarSymCompiler<LocalSolver>,
    compiled_schema: &CompiledSchema,
    envs: &[cedar_policy::RequestEnv],
    sets: &HashMap<&str, PolicySet>,
    check: &Check,
) -> Result<CheckResult, String> {
    match check.kind {
        CheckKind::AlwaysAllows => {
            let name = check.set.as_deref().unwrap_or_default();
            let set = operand(sets, &check.set, "the", &check.id)?;
            for env in envs {
                let compiled = CompiledPolicySet::compile(set, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let counterexample = compiler
                    .check_always_allows_with_counterexample_opt(&compiled)
                    .await
                    .map_err(|e| format!("solver query failed: {e}"))?;
                if let Some(cex) = counterexample {
                    let response =
                        Authorizer::new().is_authorized(&cex.request, set, &cex.entities);
                    if response.decision() == Decision::Deny {
                        let json = counterexample_json(&cex, &[(name, response.decision())])?;
                        return Ok(violated(
                            check,
                            json,
                            format!("`{name}` denies on the counterexample request"),
                        ));
                    }
                    return Ok(unconfirmed(check));
                }
            }
            Ok(holds(check))
        }
        CheckKind::AlwaysDenies => {
            let name = check.set.as_deref().unwrap_or_default();
            let set = operand(sets, &check.set, "the", &check.id)?;
            for env in envs {
                let compiled = CompiledPolicySet::compile(set, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let counterexample = compiler
                    .check_always_denies_with_counterexample_opt(&compiled)
                    .await
                    .map_err(|e| format!("solver query failed: {e}"))?;
                if let Some(cex) = counterexample {
                    let response =
                        Authorizer::new().is_authorized(&cex.request, set, &cex.entities);
                    if response.decision() == Decision::Allow {
                        let json = counterexample_json(&cex, &[(name, response.decision())])?;
                        return Ok(violated(
                            check,
                            json,
                            format!("`{name}` allows on the counterexample request"),
                        ));
                    }
                    return Ok(unconfirmed(check));
                }
            }
            Ok(holds(check))
        }
        CheckKind::NeverErrors => {
            let name = check.set.as_deref().unwrap_or_default();
            let set = operand(sets, &check.set, "the", &check.id)?;
            for env in envs {
                for policy in set.policies() {
                    let compiled = CompiledPolicy::compile(policy, env, compiled_schema)
                        .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                    let counterexample = compiler
                        .check_never_errors_with_counterexample_opt(&compiled)
                        .await
                        .map_err(|e| format!("solver query failed: {e}"))?;
                    if let Some(cex) = counterexample {
                        let response =
                            Authorizer::new().is_authorized(&cex.request, set, &cex.entities);
                        if response.diagnostics().errors().next().is_some() {
                            let json = counterexample_json(&cex, &[(name, response.decision())])?;
                            return Ok(violated(
                                check,
                                json,
                                format!(
                                    "a policy in `{name}` errors on the counterexample request"
                                ),
                            ));
                        }
                        return Ok(unconfirmed(check));
                    }
                }
            }
            Ok(holds(check))
        }
        CheckKind::Implies => {
            let from_name = check.from.as_deref().unwrap_or_default();
            let to_name = check.to.as_deref().unwrap_or_default();
            let from = operand(sets, &check.from, "the `from`", &check.id)?;
            let to = operand(sets, &check.to, "the `to`", &check.id)?;
            for env in envs {
                let from_compiled = CompiledPolicySet::compile(from, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let to_compiled = CompiledPolicySet::compile(to, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let counterexample = compiler
                    .check_implies_with_counterexample_opt(&from_compiled, &to_compiled)
                    .await
                    .map_err(|e| format!("solver query failed: {e}"))?;
                if let Some(cex) = counterexample {
                    let authorizer = Authorizer::new();
                    let from_decision = authorizer
                        .is_authorized(&cex.request, from, &cex.entities)
                        .decision();
                    let to_decision = authorizer
                        .is_authorized(&cex.request, to, &cex.entities)
                        .decision();
                    if from_decision == Decision::Allow && to_decision == Decision::Deny {
                        let json = counterexample_json(
                            &cex,
                            &[(from_name, from_decision), (to_name, to_decision)],
                        )?;
                        return Ok(violated(
                            check,
                            json,
                            format!("`{from_name}` allows but `{to_name}` denies on the counterexample request"),
                        ));
                    }
                    return Ok(unconfirmed(check));
                }
            }
            Ok(holds(check))
        }
        CheckKind::Equivalent => {
            let left_name = check.left.as_deref().unwrap_or_default();
            let right_name = check.right.as_deref().unwrap_or_default();
            let left = operand(sets, &check.left, "the `left`", &check.id)?;
            let right = operand(sets, &check.right, "the `right`", &check.id)?;
            for env in envs {
                let left_compiled = CompiledPolicySet::compile(left, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let right_compiled = CompiledPolicySet::compile(right, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let counterexample = compiler
                    .check_equivalent_with_counterexample_opt(&left_compiled, &right_compiled)
                    .await
                    .map_err(|e| format!("solver query failed: {e}"))?;
                if let Some(cex) = counterexample {
                    let authorizer = Authorizer::new();
                    let left_decision = authorizer
                        .is_authorized(&cex.request, left, &cex.entities)
                        .decision();
                    let right_decision = authorizer
                        .is_authorized(&cex.request, right, &cex.entities)
                        .decision();
                    if left_decision != right_decision {
                        let json = counterexample_json(
                            &cex,
                            &[(left_name, left_decision), (right_name, right_decision)],
                        )?;
                        return Ok(violated(
                            check,
                            json,
                            format!("`{left_name}` and `{right_name}` decide differently on the counterexample request"),
                        ));
                    }
                    return Ok(unconfirmed(check));
                }
            }
            Ok(holds(check))
        }
        CheckKind::Disjoint => {
            let left_name = check.left.as_deref().unwrap_or_default();
            let right_name = check.right.as_deref().unwrap_or_default();
            let left = operand(sets, &check.left, "the `left`", &check.id)?;
            let right = operand(sets, &check.right, "the `right`", &check.id)?;
            for env in envs {
                let left_compiled = CompiledPolicySet::compile(left, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let right_compiled = CompiledPolicySet::compile(right, env, compiled_schema)
                    .map_err(|e| format!("symbolic compilation failed: {e}"))?;
                let counterexample = compiler
                    .check_disjoint_with_counterexample_opt(&left_compiled, &right_compiled)
                    .await
                    .map_err(|e| format!("solver query failed: {e}"))?;
                if let Some(cex) = counterexample {
                    let authorizer = Authorizer::new();
                    let left_decision = authorizer
                        .is_authorized(&cex.request, left, &cex.entities)
                        .decision();
                    let right_decision = authorizer
                        .is_authorized(&cex.request, right, &cex.entities)
                        .decision();
                    if left_decision == Decision::Allow && right_decision == Decision::Allow {
                        let json = counterexample_json(
                            &cex,
                            &[(left_name, left_decision), (right_name, right_decision)],
                        )?;
                        return Ok(violated(
                            check,
                            json,
                            format!("`{left_name}` and `{right_name}` both allow on the counterexample request"),
                        ));
                    }
                    return Ok(unconfirmed(check));
                }
            }
            Ok(holds(check))
        }
    }
}

/// A solver counterexample that the concrete Cedar authorizer did not confirm
/// with the expected violation relation. Reported as `error`, never as
/// `violated` — an unconfirmed counterexample must not look like a finding.
fn unconfirmed(check: &Check) -> CheckResult {
    errored(
        check,
        "the solver produced a counterexample the Cedar authorizer did not confirm; refusing to report it as violated".to_string(),
    )
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::*;

    #[test]
    fn solver_command_splits_program_and_args() {
        assert_eq!(
            parse_solver("z3 -in").unwrap(),
            ("z3".to_string(), vec!["-in".to_string()])
        );
        assert_eq!(
            parse_solver(DEFAULT_SOLVER).unwrap(),
            (
                "cvc5".to_string(),
                vec![
                    "--lang".to_string(),
                    "smt".to_string(),
                    "--tlimit=60000".to_string()
                ]
            )
        );
        assert!(parse_solver("   ").is_err());
    }

    #[test]
    fn versions_must_match_exactly() {
        let sdk = get_sdk_version().to_string();
        let lang = get_lang_version();
        let lang = format!("{}.{}", lang.major, lang.minor);
        assert!(check_versions(&CedarVersions { sdk, lang }).is_ok());
        assert!(check_versions(&CedarVersions {
            sdk: "0.0.0".to_string(),
            lang: get_lang_version().to_string(),
        })
        .is_err());
    }
}
