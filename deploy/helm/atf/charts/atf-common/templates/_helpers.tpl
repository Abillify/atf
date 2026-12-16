{{/*
Shared helpers for the ATF service subcharts.

Every helper takes a dict. The convention throughout the chart:

  dict "ctx" . "name" "<component>"

where "ctx" is the subchart root context (whose .Values IS the component
block, e.g. the parent's `runtime:` values) and "name" is the component
short name (runtime, gate, search, extract, control). Object names derive
from the release name alone, so cross-subchart references (for example the
Extract chart pointing at the Search Service) resolve without any single
chart owning the naming.
*/}}

{{- define "atf.name" -}}
{{- .ctx.Values.global.nameOverride | default .ctx.Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Full object name for one component: "<release>-<component>", lowercased so a
release name with dots or capitals still produces a valid RFC 1123 name.
*/}}
{{- define "atf.fullname" -}}
{{- if .ctx.Values.global.fullnameOverride -}}
{{- printf "%s-%s" .ctx.Values.global.fullnameOverride .name | lower | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .ctx.Release.Name .name | lower | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "atf.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "atf.selectorLabels" -}}
app.kubernetes.io/name: {{ include "atf.name" (dict "ctx" .ctx) }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .name }}
{{- end -}}

{{- define "atf.labels" -}}
helm.sh/chart: {{ include "atf.chart" .ctx }}
{{ include "atf.selectorLabels" . }}
app.kubernetes.io/part-of: atf
app.kubernetes.io/version: {{ .ctx.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .ctx.Release.Service }}
{{- end -}}

{{- define "atf.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- .Values.serviceAccount.name | default (include "atf.fullname" (dict "ctx" .ctx "name" .Component)) | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- required (printf "%s: serviceAccount.name is required when serviceAccount.create is false" .Component) .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Image reference: "<registry>/<repository>@<digest>" when a digest is pinned,
"<registry>/<repository>:<tag>" otherwise. The tag falls back to the chart's
appVersion, so a released chart always names a released product version.
*/}}
{{- define "atf.image" -}}
{{- $registry := .ctx.Values.global.image.registry -}}
{{- if .digest -}}
{{- printf "%s/%s@%s" $registry .repository .digest -}}
{{- else -}}
{{- $tag := .ctx.Values.global.image.tag | default .ctx.Chart.AppVersion -}}
{{- printf "%s/%s:%s" $registry .repository $tag -}}
{{- end -}}
{{- end -}}

{{/*
Pod-level security context. 65532:65532 is the unprivileged user baked into
every ATF image (deploy/images/Dockerfile.*); fsGroup makes the emptyDir
volumes writable for it under readOnlyRootFilesystem.
*/}}
{{- define "atf.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 65532
runAsGroup: 65532
fsGroup: 65532
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/*
Container-level security context. The read-only root filesystem is paired
with the /tmp emptyDir every ATF pod mounts (see atf.volumes).
*/}}
{{- define "atf.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop:
    - ALL
{{- end -}}

{{/*
In-cluster URL of a component's Service, used for the wiring the chart owns
(Control -> Runtime, Extract -> Search). The port defaults to 80, the
chart's fixed internal Service port; pass "port" explicitly to override.
*/}}
{{- define "atf.serviceURL" -}}
{{- $port := .port | default 80 -}}
{{- $scheme := .scheme | default "http" -}}
{{- printf "%s://%s.%s.svc.cluster.local:%v" $scheme (include "atf.fullname" (dict "ctx" .ctx "name" .name)) .ctx.Release.Namespace $port -}}
{{- end -}}

{{/*
Environment every ATF service needs regardless of operator configuration.
Service-specific required variables (embedding endpoints, vision models,
database credentials) arrive through extraEnv and the existing-Secret
reference; this helper only sets what the chart itself owns. The Gate is
deliberately excluded from PORT: it listens on server.port from its mounted
config.yaml (MCPGATE_CONFIG_DIR), not on an environment variable.
*/}}
{{- define "atf.defaultEnv" -}}
{{- if ne .Component "gate" }}
- name: PORT
  value: {{ .Values.containerPort | quote }}
{{- end }}
{{- /*
Operating profile (ATF_PROFILE): exported to the four services that read it
only when global.profile is set. It overrides the per-service variable
(APP_ENV / MCPGATE_ENV / NODE_ENV), so it is deliberately opt-in: the chart
never makes a profile decision the operator did not state.
*/}}
{{- if and (ne .Component "control") .Values.global.profile }}
- name: ATF_PROFILE
  value: {{ .Values.global.profile | quote }}
{{- end }}
{{- /*
Declared replica count for the production-readiness gate: the worst case the
workload can reach (the HPA ceiling when autoscaling is on, replicaCount
otherwise), so a rollout with more than one replica and no shared rate-limit /
approval store is refused by the service instead of silently handing every
replica its own budget. The Gate reads MCPGATE_REPLICAS; Runtime, Search and
Extract read REPLICAS. extraEnv is rendered after this block and wins.
*/}}
{{- if ne .Component "control" }}
- name: {{ ternary "MCPGATE_REPLICAS" "REPLICAS" (eq .Component "gate") }}
  value: {{ ternary .Values.autoscaling.maxReplicas .Values.replicaCount .Values.autoscaling.enabled | int | quote }}
{{- end }}
{{- /*
Shared Redis (global.redis): the chart ships no Redis, it only exports the URL
of an existing Secret. Runtime reads REDIS_URL, Search and Extract read
RATE_LIMIT_REDIS_URL (their rate limiter budgets are per-process without it,
and the production gate refuses more than one replica without it). The Gate is
deliberately excluded: it configures Redis in its mounted config.yaml
(server.rateLimit.store, monitoring.cluster) or through
MCPGATE_TRANSACTION_REDIS_URL in the Gate Secret. extraEnv is rendered after
this block and wins.
*/}}
{{- if .Values.global.redis.enabled }}
{{- if eq .Component "runtime" }}
- name: REDIS_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.global.redis.urlSecret.name | quote }}
      key: {{ .Values.global.redis.urlSecret.key | quote }}
{{- end }}
{{- if or (eq .Component "search") (eq .Component "extract") }}
- name: RATE_LIMIT_REDIS_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.global.redis.urlSecret.name | quote }}
      key: {{ .Values.global.redis.urlSecret.key | quote }}
{{- end }}
{{- end }}
{{- if eq .Component "runtime" }}
- name: APP_ENV
  value: {{ .Values.config.appEnv | quote }}
- name: MIGRATE_ON_START
  value: "false"
{{- with .Values.flowsConfigMap }}
- name: FLOWS_DIR
  value: /config/flows
{{- end }}
{{- end }}
{{- if or (eq .Component "search") (eq .Component "extract") }}
- name: MIGRATE_ON_START
  value: "false"
{{- end }}
{{- if has .Component (list "runtime" "gate" "search" "extract") }}
{{- with .Values.config.tls }}
{{- if .spiffe }}
# SPIFFE workload identity (ADR 0070 (b)): the spiffe-helper sidecar
# (atf.spiffeHelperContainer) writes the rotated SVID, its key and the trust
# bundle into a shared emptyDir; the service watches these files and swaps the
# listener context in place without a restart. Until the helper's
# first write the files are missing and the service crash-loops by design —
# the emptyDir survives container restarts inside the pod, so it converges.
- name: TLS_CERT_FILE
  value: /etc/atf/spiffe/svid.pem
- name: TLS_KEY_FILE
  value: /etc/atf/spiffe/svid_key.pem
{{- if .mtls }}
- name: TLS_CLIENT_CA_FILE
  value: /etc/atf/spiffe/bundle.pem
{{- end }}
{{- else }}{{- with .secretName }}
# Direct service TLS: the PEM pair comes from an existing
# kubernetes.io/tls Secret mounted read-only at /etc/atf/tls (see the
# per-service deployment template). The chart wires the env vars and the
# HTTPS probes; the workload itself terminates TLS.
- name: TLS_CERT_FILE
  value: /etc/atf/tls/tls.crt
- name: TLS_KEY_FILE
  value: /etc/atf/tls/tls.key
{{- end }}{{- end }}
{{- if and .mtls (not .spiffe) }}
{{- fail "config.tls.mtls requires config.tls.spiffe: the kubelet probes cannot present a client certificate, so mTLS is only operable with the helper's SVID-backed exec probes (see DEPLOYMENT.md)" }}
{{- end }}
{{- with .allowedSpiffeIds }}
{{- if ne $.Component "runtime" }}
# ADR 0070 (d): a verified client certificate must additionally carry a URI
# SAN under one of these comma-separated SPIFFE prefixes. Never wired for the
# Runtime — its listener cannot expose peer certificates and it refuses the
# variable at startup, so atf.validateTls fails the render instead.
- name: TLS_ALLOWED_SPIFFE_IDS
  value: {{ . | quote }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- if eq .Component "extract" }}
{{- if .Values.config.autoSearchUrl }}
- name: SEARCH_URL
  value: {{ include "atf.serviceURL" (dict "ctx" .ctx "name" "search" "scheme" (ternary "https" "http" .Values.config.searchTls)) | quote }}
{{- end }}
{{- /*
The chart runs LibreOffice as a subprocess inside the Extract pod
(CONVERTER_MODE=local); the production gate refuses that unless the operator
acknowledges it. config.converterAllowLocalHtml (default true) is that
acknowledgement, so a stock install starts; set it false once an isolated
converter is wired in through extraEnv and the pod spec.
*/}}
{{- if .Values.config.converterAllowLocalHtml }}
- name: CONVERTER_ALLOW_LOCAL_HTML
  value: "true"
{{- end }}
{{- end }}
{{- if eq .Component "gate" }}
{{- with .Values.configMap }}
- name: MCPGATE_CONFIG_DIR
  value: /config
{{- end }}
- name: MCPGATE_ENV
  value: {{ .Values.config.env | quote }}
{{- end }}
{{- if eq .Component "control" }}
{{- if .Values.config.autoBackendUrl }}
- name: NEXT_PUBLIC_BACKEND_URL
  value: {{ include "atf.serviceURL" (dict "ctx" .ctx "name" "runtime") | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/*
The always-present volumes: a writable /tmp under the read-only root
filesystem (Extract's LibreOffice needs HOME-writable scratch space; the
Extract image sets its user home to /tmp, so the same emptyDir covers it).
tmpSizeLimit optionally caps the emptyDir (defaults to the node's
ephemeral-storage limits).
*/}}
{{- define "atf.volumes" -}}
- name: tmp
  emptyDir:
    {{- with .Values.tmpSizeLimit }}
    sizeLimit: {{ . }}
    {{- else }}
    {}
    {{- end }}
{{- end -}}

{{- define "atf.volumeMounts" -}}
- name: tmp
  mountPath: /tmp
{{- end -}}

{{/*
Fail-fast validation of config.tls (ADR 0070). The rules mirror
what the services enforce at startup, so a broken identity wiring fails the
render instead of crash-looping a pod: mTLS without the helper would fail
every kubelet probe, a SPIFFE allowlist without mTLS is unenforceable, and
the Runtime listener refuses TLS_ALLOWED_SPIFFE_IDS outright.
*/}}
{{- define "atf.validateTls" -}}
{{- $tls := .tls -}}
{{- if $tls -}}
{{- if and $tls.mtls (not $tls.spiffe) -}}
{{- fail (printf "%s: config.tls.mtls requires config.tls.spiffe — kubelet probes cannot present a client certificate, so mTLS is only operable with the helper's SVID-backed exec probes (see DEPLOYMENT.md)" .name) -}}
{{- end -}}
{{- if and $tls.allowedSpiffeIds (not $tls.mtls) -}}
{{- fail (printf "%s: config.tls.allowedSpiffeIds requires config.tls.mtls — a SPIFFE allowlist is meaningless without client-certificate verification" .name) -}}
{{- end -}}
{{- if and $tls.allowedSpiffeIds (eq .name "runtime") -}}
{{- fail "runtime: config.tls.allowedSpiffeIds is refused — the Runtime listener cannot expose peer certificates and the service rejects TLS_ALLOWED_SPIFFE_IDS at startup (ADR 0070 (d)); set it on gate/search/extract instead" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
SPIFFE helper sidecar (ADR 0070 (b)). The upstream spiffe-helper
writes the SVID, its key and the trust bundle into a shared emptyDir and
renews them before expiry; the service watches the same files and hot-reloads
its listener. ATF never talks to the Workload API itself — the
helper is the only process that does, which keeps the trust-domain plumbing
outside the application images.

The image digest is required (values.schema.json): a mutable tag would let the
identity path change silently. The helper runs as the same unprivileged uid as
the service so the emptyDir files land readable (fsGroup on the pod handles
the group). agentSocketHostPath defaults to the SPIRE-agent node socket; set
it "" when the Workload API is reachable another way (the emptyDir mount is
then omitted and agentAddress must point somewhere the pod can reach).
*/}}
{{- define "atf.spiffeHelperContainer" -}}
{{- $spiffe := .spiffe -}}
- name: spiffe-helper
  image: {{ printf "%s/%s@%s" .ctx.Values.global.image.registry $spiffe.image.repository $spiffe.image.digest | quote }}
  imagePullPolicy: {{ .ctx.Values.image.pullPolicy | default .ctx.Values.global.image.pullPolicy }}
  securityContext:
    {{- include "atf.containerSecurityContext" .ctx | nindent 4 }}
  args:
    - "-config"
    - "/etc/atf/spiffe-helper/helper.conf"
  volumeMounts:
    - name: spiffe-svid
      mountPath: /etc/atf/spiffe
    - name: spiffe-helper-config
      mountPath: /etc/atf/spiffe-helper
      readOnly: true
    {{- with $spiffe.agentSocketHostPath | default "/run/spire/sockets" }}
    - name: spiffe-agent-socket
      mountPath: {{ . }}
      readOnly: true
    {{- end }}
{{- end -}}

{{/*
Volumes the SPIFFE helper needs: the shared emptyDir (service reads, helper
writes) and the rendered helper config (see atf.spiffeHelperConfig). The
agent socket hostPath is optional — see atf.spiffeHelperContainer.
*/}}
{{- define "atf.spiffeHelperVolumes" -}}
{{- $spiffe := .spiffe -}}
- name: spiffe-svid
  emptyDir: {}
- name: spiffe-helper-config
  configMap:
    name: {{ printf "%s-spiffe-helper" (include "atf.fullname" (dict "ctx" .ctx "name" .name)) }}
    defaultMode: 420
{{- with $spiffe.agentSocketHostPath | default "/run/spire/sockets" }}
- name: spiffe-agent-socket
  hostPath:
    path: {{ . }}
    type: "Socket"
{{- end }}
{{- end -}}

{{/*
spiffe-helper HCL config (ADR 0070 (b)). Daemon mode with the file-watcher is
the upstream-recommended shape: the helper keeps running, renews the SVID
before expiry, and replaces the files atomically — which is exactly the
file-replacement rotation every ATF service hot-reloads. The file
names match what atf.defaultEnv wires as TLS_CERT_FILE/TLS_KEY_FILE; the
bundle is the trust bundle the mTLS listener verifies against.
*/}}
{{- define "atf.spiffeHelperConfig" -}}
{{- $spiffe := .spiffe -}}
{{- $agentAddress := $spiffe.agentAddress | default "/run/spire/sockets/agent.sock" -}}
# Rendered by the ATF Helm chart — do not edit; change the values instead.
# spiffe-helper (https://github.com/spiffe/spiffe-helper) in daemon mode with
# the file watcher: it fetches the pod's SVID from the SPIRE agent, renews it
# before expiry, and replaces the files in cert_dir atomically. Every ATF
# service watches its TLS files and swaps the listener context without a
# restart (ADR 0070 (b)), so no cmd/pid_file_name/renew_signal here.
agent_address = "{{ $agentAddress }}"
cert_dir = "/etc/atf/spiffe"
svid_file_name = "svid.pem"
svid_key_file_name = "svid_key.pem"
svid_bundle_file_name = "bundle.pem"
# The service reads these as the same unprivileged uid (65532) the helper
# runs as; the key stays owner-only.
cert_file_mode = 0644
key_file_mode = 0600
{{- end -}}

{{/*
Rendering of the common Deployment. Parameters (dict):
  ctx              subchart root context
  name             component name
  livenessPath     liveness probe path
  readinessPath    readiness probe path
  extraVolumes     optional additional volume specs (YAML string)
  extraMounts      optional additional volumeMount specs (YAML string)
  extraEnv         optional additional env entries for the main container,
                   rendered before .Values.extraEnv so an operator's own
                   entry of the same name wins (YAML list string)
  extraContainers  optional additional containers for the pod, rendered after
                   the main container (YAML string, list items at the
                   container indentation). Used by the Runtime's sandbox
                   runner sidecar (ADR 0064); no other chart passes it.

Beyond these chart-internal mounts, every service also renders its own
.Values.extraVolumes / .Values.extraVolumeMounts (YAML strings), which is how
an operator mounts a projected secret directory for the `NAME_FILE` secret
variables (ADR 0040) without the chart learning anything about its content.
*/}}
{{- define "atf.deployment" -}}
{{- $ctx := .ctx -}}
{{- $c := .name -}}
{{- $root := dict "ctx" $ctx "Component" $c "Values" $ctx.Values -}}
{{- include "atf.validateTls" (dict "name" $c "tls" $ctx.Values.config.tls) -}}
{{/* Direct service TLS flips the kubelet probes to HTTPS (kubelet does not
verify probe certificates, so no CA wiring is needed here). Client
verification (TLS_CLIENT_CA_FILE) is deliberately NOT wired by the chart:
kubelet httpGet probes cannot present client certificates, so enabling mTLS
on the probe port would fail every probe — see DEPLOYMENT.md. With
config.tls.mtls (which requires the SPIFFE helper) the probes become exec
probes: kubelet runs them inside the pod, and the in-pod fetch presents the
pod's own SVID from the helper's directory, so mTLS holds on the probe port
too. */}}
{{- $probeScheme := "HTTP" -}}
{{- $tls := $ctx.Values.config.tls -}}
{{- if $tls -}}
{{- if $tls.secretName -}}
{{- $probeScheme = "HTTPS" -}}
{{- end -}}
{{- if $tls.spiffe -}}
{{- $probeScheme = "HTTPS" -}}
{{- end -}}
{{- end -}}
{{- $mtlsProbes := and $tls $tls.mtls -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "atf.fullname" (dict "ctx" $ctx "name" $c) }}
  labels:
    {{- include "atf.labels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
spec:
  revisionHistoryLimit: 3
  {{- if not $ctx.Values.autoscaling.enabled }}
  replicas: {{ $ctx.Values.replicaCount }}
  {{- end }}
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  selector:
    matchLabels:
      {{- include "atf.selectorLabels" (dict "ctx" $ctx "name" $c) | nindent 6 }}
  template:
    metadata:
      labels:
        {{- include "atf.selectorLabels" (dict "ctx" $ctx "name" $c) | nindent 8 }}
      {{- if or $ctx.Values.global.podAnnotations $ctx.Values.podAnnotations }}
      annotations:
        {{- with $ctx.Values.global.podAnnotations }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
        {{- with $ctx.Values.podAnnotations }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
      {{- end }}
    spec:
      serviceAccountName: {{ include "atf.serviceAccountName" $root }}
      automountServiceAccountToken: false
      securityContext:
        {{- include "atf.podSecurityContext" $ctx | nindent 8 }}
      {{- with $ctx.Values.global.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $ctx.Values.nodeSelector | default $ctx.Values.global.nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $ctx.Values.tolerations | default $ctx.Values.global.tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $ctx.Values.affinity }}
      affinity:
        {{- toYaml . | nindent 8 }}
      {{- else }}{{- with $ctx.Values.global.affinity }}
      affinity:
        {{- toYaml . | nindent 8 }}
      {{- end }}{{- end }}
      {{- with $ctx.Values.global.topologySpreadConstraints }}
      topologySpreadConstraints:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      containers:
        - name: {{ $c }}
          image: {{ include "atf.image" (dict "ctx" $ctx "repository" $ctx.Values.image.repository "digest" $ctx.Values.image.digest) | quote }}
          imagePullPolicy: {{ $ctx.Values.image.pullPolicy | default $ctx.Values.global.image.pullPolicy }}
          securityContext:
            {{- include "atf.containerSecurityContext" $ctx | nindent 12 }}
          ports:
            - name: http
              containerPort: {{ $ctx.Values.containerPort }}
          env:
            {{- include "atf.defaultEnv" $root | trim | nindent 12 }}
            {{- with .extraEnv }}
            {{- . | nindent 12 }}
            {{- end }}
            {{- with $ctx.Values.extraEnv }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          {{- $secretName := index $ctx.Values.global.secrets $c | default "" }}
          {{- if or $secretName $ctx.Values.extraEnvFrom }}
          envFrom:
            {{- if $secretName }}
            - secretRef:
                name: {{ $secretName | quote }}
            {{- end }}
            {{- with $ctx.Values.extraEnvFrom }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          {{- end }}
          {{- if $mtlsProbes }}
          # mTLS probes: kubelet's own HTTP(S) probes cannot present a client
          # certificate, so they run as exec probes inside the pod instead.
          # The in-pod fetch presents the pod's own SVID (the helper's files)
          # and trusts the trust bundle, so it passes the mTLS listener.
          # Verified against Bun.serve (requestCert + rejectUnauthorized).
          livenessProbe:
            exec:
              command:
                - /usr/local/bin/bun
                - "-e"
                - {{ printf "const t=require('node:fs');const p=await fetch('https://127.0.0.1:%v%s',{tls:{cert:t.readFileSync('/etc/atf/spiffe/svid.pem'),key:t.readFileSync('/etc/atf/spiffe/svid_key.pem'),ca:t.readFileSync('/etc/atf/spiffe/bundle.pem')}});process.exit(p.ok?0:1)" (int $ctx.Values.containerPort) .livenessPath | quote }}
            initialDelaySeconds: 15
            periodSeconds: 10
            timeoutSeconds: 3
            failureThreshold: 6
          readinessProbe:
            exec:
              command:
                - /usr/local/bin/bun
                - "-e"
                - {{ printf "const t=require('node:fs');const p=await fetch('https://127.0.0.1:%v%s',{tls:{cert:t.readFileSync('/etc/atf/spiffe/svid.pem'),key:t.readFileSync('/etc/atf/spiffe/svid_key.pem'),ca:t.readFileSync('/etc/atf/spiffe/bundle.pem')}});process.exit(p.ok?0:1)" (int $ctx.Values.containerPort) .readinessPath | quote }}
            initialDelaySeconds: 5
            periodSeconds: 5
            timeoutSeconds: 3
            failureThreshold: 3
          {{- else }}
          livenessProbe:
            httpGet:
              path: {{ .livenessPath }}
              port: http
              scheme: {{ $probeScheme }}
            initialDelaySeconds: 15
            periodSeconds: 10
            timeoutSeconds: 3
            failureThreshold: 6
          readinessProbe:
            httpGet:
              path: {{ .readinessPath }}
              port: http
              scheme: {{ $probeScheme }}
            initialDelaySeconds: 5
            periodSeconds: 5
            timeoutSeconds: 3
            failureThreshold: 3
          {{- end }}
          resources:
            requests:
              {{- toYaml $ctx.Values.resources.requests | nindent 14 }}
            limits:
              {{- toYaml $ctx.Values.resources.limits | nindent 14 }}
          volumeMounts:
            {{- include "atf.volumeMounts" $ctx | nindent 12 }}
            {{- if $tls }}{{- if $tls.spiffe }}
            - name: spiffe-svid
              mountPath: /etc/atf/spiffe
              readOnly: true
            {{- end }}{{- end }}
            {{- with .extraMounts }}
            {{- . | nindent 12 }}
            {{- end }}
            {{- with $ctx.Values.extraVolumeMounts }}
            {{- . | nindent 12 }}
            {{- end }}
      {{- if $tls }}{{- if $tls.spiffe }}
      # The SPIFFE helper runs alongside the service (ADR 0070 (b)); the pod
      # is not Ready until both containers pass, so traffic only arrives once
      # the SVID files exist.
      {{- include "atf.spiffeHelperContainer" (dict "ctx" $ctx "spiffe" $tls.spiffe) | nindent 8 }}
      {{- end }}{{- end }}
        {{- with .extraContainers }}
        {{- . | nindent 8 }}
        {{- end }}
      volumes:
        {{- include "atf.volumes" $ctx | nindent 8 }}
        {{- if $tls }}{{- if $tls.spiffe }}
        {{- include "atf.spiffeHelperVolumes" (dict "ctx" $ctx "name" $c "spiffe" $tls.spiffe) | nindent 8 }}
        {{- end }}{{- end }}
        {{- with .extraVolumes }}
        {{- . | nindent 8 }}
        {{- end }}
        {{- with $ctx.Values.extraVolumes }}
        {{- . | nindent 8 }}
        {{- end }}
{{- if $tls }}{{- if $tls.spiffe }}
---
# spiffe-helper configuration for this component (see atf.spiffeHelperConfig).
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ printf "%s-spiffe-helper" (include "atf.fullname" (dict "ctx" $ctx "name" $c)) }}
  labels:
    {{- include "atf.labels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
data:
  helper.conf: |
    {{- include "atf.spiffeHelperConfig" (dict "spiffe" $tls.spiffe) | nindent 4 }}
{{- end }}{{- end }}
{{- end -}}

{{/*
Service for one component. ClusterIP by default; the port defaults to 80 so
the cross-service URLs the chart generates stay short and stable (see the
note on atf.serviceURL about changing it).
*/}}
{{- define "atf.service" -}}
{{- $ctx := .ctx -}}
{{- $c := .name -}}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "atf.fullname" (dict "ctx" $ctx "name" $c) }}
  labels:
    {{- include "atf.labels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
spec:
  type: {{ $ctx.Values.service.type | default "ClusterIP" }}
  ports:
    - name: http
      port: {{ $ctx.Values.service.port | default 80 }}
      targetPort: http
      protocol: TCP
  selector:
    {{- include "atf.selectorLabels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
{{- end -}}

{{/*
HorizontalPodAutoscaler (autoscaling/v2). Disabled by default; when enabled
the Deployment must not set replicas, which atf.deployment already honours.
*/}}
{{- define "atf.hpa" -}}
{{- $ctx := .ctx -}}
{{- $c := .name -}}
{{- if $ctx.Values.autoscaling.enabled }}
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "atf.fullname" (dict "ctx" $ctx "name" $c) }}
  labels:
    {{- include "atf.labels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "atf.fullname" (dict "ctx" $ctx "name" $c) }}
  minReplicas: {{ $ctx.Values.autoscaling.minReplicas }}
  maxReplicas: {{ $ctx.Values.autoscaling.maxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ $ctx.Values.autoscaling.targetCPUUtilizationPercentage }}
    {{- if $ctx.Values.autoscaling.targetMemoryUtilizationPercentage }}
    - type: Resource
      resource:
        name: memory
        target:
          type: Utilization
          averageUtilization: {{ $ctx.Values.autoscaling.targetMemoryUtilizationPercentage }}
    {{- end }}
{{- end }}
{{- end -}}

{{/*
PodDisruptionBudget. Keeps a component available during voluntary
disruptions (node drains).
*/}}
{{- define "atf.pdb" -}}
{{- $ctx := .ctx -}}
{{- $c := .name -}}
{{- if $ctx.Values.podDisruptionBudget.enabled }}
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ include "atf.fullname" (dict "ctx" $ctx "name" $c) }}
  labels:
    {{- include "atf.labels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
spec:
  {{- with $ctx.Values.podDisruptionBudget.minAvailable }}
  minAvailable: {{ . }}
  {{- end }}
  {{- with $ctx.Values.podDisruptionBudget.maxUnavailable }}
  maxUnavailable: {{ . }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "atf.selectorLabels" (dict "ctx" $ctx "name" $c) | nindent 6 }}
{{- end }}
{{- end -}}

{{/*
NetworkPolicy for one component: default-deny ingress, plus one allow rule
per client component listed in .clients (same namespace, same release).
The topology comes from design.md: control->runtime, runtime->gate/search,
search<->extract. Control is the user-facing edge and additionally accepts
ingress from anywhere when .publicIngress is true.

The Extract -> converter hop needs no policy: the converter (LibreOffice)
runs as a local subprocess inside the Extract pod, not as a network peer.
*/}}
{{- define "atf.networkPolicy" -}}
{{- $ctx := .ctx -}}
{{- $c := .name -}}
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ include "atf.fullname" (dict "ctx" $ctx "name" $c) }}
  labels:
    {{- include "atf.labels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
spec:
  podSelector:
    matchLabels:
      {{- include "atf.selectorLabels" (dict "ctx" $ctx "name" $c) | nindent 6 }}
  policyTypes:
    - Ingress
  {{- if or .publicIngress .clients }}
  ingress:
    {{- if .publicIngress }}
    - ports:
        - port: http
          protocol: TCP
    {{- end }}
    {{- range $client := .clients }}
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: {{ $ctx.Release.Namespace }}
          podSelector:
            matchLabels:
              {{- include "atf.selectorLabels" (dict "ctx" $ctx "name" $client) | nindent 14 }}
      ports:
        - port: http
          protocol: TCP
    {{- end }}
  {{- end }}
{{- end -}}

{{/*
One-shot schema migration Job as a Helm hook (pre-install,pre-upgrade).
Runs the standalone migrator of the service image
(`bun run scripts/migrate.ts`, see apps/<service>/scripts/migrate.ts) with
only the database URL from the service Secret — no model or auth config.
The replicas run with MIGRATE_ON_START=false (atf.defaultEnv), so the hook
is the single migration point; the migrators serialise on their advisory
lock even if a replica boots mid-migration.

Parameters (dict):
  ctx      subchart root context
  name     component name (runtime | search | extract)
  urlEnv   environment variable the migrator reads (DATABASE_URL | POSTGRES_URL | EXTRACT_DATABASE_URL)
  operatorUrlEnv  optional: the operator-role connection (POSTGRES_OPERATOR_URL |
           EXTRACT_DATABASE_OPERATOR_URL, ADR 0061 operator-role separation). It is
           read from the same Secret as an optional key, so the migration runs as
           the owner role once the key exists and as urlEnv's role until then.
  weight   hook weight, so several migration Jobs run in a defined order
*/}}
{{- define "atf.migrationJob" -}}
{{- $ctx := .ctx -}}
{{- $c := .name -}}
{{- if $ctx.Values.migration.enabled }}
{{- $secretName := index $ctx.Values.global.secrets $c | default "" }}
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ printf "%s-migrate-%s" (include "atf.fullname" (dict "ctx" $ctx "name" $c)) ($ctx.Release.Revision | toString) | trunc 63 | trimSuffix "-" }}
  labels:
    {{- include "atf.labels" (dict "ctx" $ctx "name" $c) | nindent 4 }}
  annotations:
    "helm.sh/hook": pre-install,pre-upgrade
    "helm.sh/hook-weight": {{ .weight | quote }}
    "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
spec:
  backoffLimit: {{ $ctx.Values.migration.backoffLimit }}
  activeDeadlineSeconds: {{ $ctx.Values.migration.activeDeadlineSeconds }}
  template:
    metadata:
      labels:
        {{- include "atf.selectorLabels" (dict "ctx" $ctx "name" $c) | nindent 8 }}
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        {{- include "atf.podSecurityContext" $ctx | nindent 8 }}
      {{- with $ctx.Values.global.imagePullSecrets }}
      imagePullSecrets:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $ctx.Values.global.nodeSelector }}
      nodeSelector:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      {{- with $ctx.Values.global.tolerations }}
      tolerations:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      containers:
        - name: migrate
          image: {{ include "atf.image" (dict "ctx" $ctx "repository" $ctx.Values.image.repository "digest" $ctx.Values.image.digest) | quote }}
          imagePullPolicy: {{ $ctx.Values.image.pullPolicy | default $ctx.Values.global.image.pullPolicy }}
          securityContext:
            {{- include "atf.containerSecurityContext" $ctx | nindent 12 }}
          command:
            - /usr/local/bin/bun
            - run
            - scripts/migrate.ts
          env:
            - name: {{ .urlEnv }}
              valueFrom:
                secretKeyRef:
                  name: {{ required (printf "%s.migration.enabled requires global.secrets.%s to name a Secret containing %s" $c $c .urlEnv) $secretName | quote }}
                  key: {{ .urlEnv | quote }}
            {{- with .operatorUrlEnv }}
            - name: {{ . }}
              valueFrom:
                secretKeyRef:
                  name: {{ $secretName | quote }}
                  key: {{ . | quote }}
                  optional: true
            {{- end }}
            {{- with $ctx.Values.migration.extraEnv }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          volumeMounts:
            {{- include "atf.volumeMounts" $ctx | nindent 12 }}
      volumes:
        {{- include "atf.volumes" $ctx | nindent 8 }}
{{- end }}
{{- end -}}
