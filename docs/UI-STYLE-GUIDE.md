# ATF Control — UI Style Guide

Status: **authoritative**. Every page and component in `apps/control/` MUST comply.
This guide defines the design language, the component contract, the responsive
rules, and the accessibility baseline for the operator dashboard.

> TL;DR — Build only from `@/lib/ui` primitives. Use semantic color tokens only
> (never raw `gray-*`/`white`). Every screen is usable on a 360 px phone. The
> nav is grouped into five sections and collapses to a burger drawer below the
> `lg` breakpoint.

---

## 1. Principles

1. **One design language.** All surfaces, text, and borders use the semantic
   design tokens (§3). No bespoke `bg-white`, `dark:bg-gray-800`, `text-gray-*`.
2. **Primitives first.** Buttons, badges, tables, tabs, cards, dialogs,
   skeletons, toasts come from `apps/control/src/lib/ui`. Don't hand-roll them.
3. **Mobile is not optional.** Every page is fully operable on a phone
   (≥ 360 px). Layouts reflow, never require horizontal page scrolling (only
   individual wide artifacts — tables, graphs — scroll inside their own box).
4. **Accessible by default.** Semantic HTML, visible focus rings, labelled
   controls, keyboard operability, adequate contrast.
5. **Calm, dense, professional.** Data-first. Restrained color — color carries
   meaning (status), not decoration. Generous whitespace on large screens,
   tighter on small.
6. **Predictable states.** Every async view has explicit loading, empty, and
   error states.

---

## 2. Foundations

- **Framework:** Next.js (App Router) + React + TypeScript.
- **Styling:** Tailwind CSS v4, `darkMode: "class"`. Tokens are CSS variables in
  `src/app/globals.css`, exposed as Tailwind colors in `tailwind.config.ts`.
- **State/data:** TanStack Query for server state; local UI state in hooks.
- **Theme:** light/dark via the `.dark` class on `<html>`, applied pre-paint by
  a blocking script in the root layout (no flash), toggled in the header.

---

## 3. Design tokens

Use these Tailwind color utilities **exclusively**. Never hardcode a palette
shade (`*-500` …), a named color (`white`, `black`) or a hex value in
components — Req 9.8. Every color flows through the design tokens below, which
are defined as CSS variables in `src/app/globals.css` (light `:root` + `.dark`
overrides) and exposed as Tailwind colors in `tailwind.config.ts`.

**Surface / text tokens:**

| Token (Tailwind)            | Role                                             |
| --------------------------- | ------------------------------------------------ |
| `bg-background`             | App/page background                              |
| `text-foreground`          | Primary text                                     |
| `bg-card` / `text-card-foreground` | Card / panel surface + its text          |
| `bg-popover` / `text-popover-foreground` | Overlays (dialogs, menus, toasts)  |
| `bg-muted` / `text-muted-foreground` | Subtle surface / secondary text        |
| `bg-secondary` / `text-secondary-foreground` | Secondary control surface      |
| `bg-accent` / `text-accent-foreground` | Primary action, active nav, links      |
| `bg-destructive` / `text-destructive-foreground` | Danger action / error state  |
| `border-border`             | All borders and dividers (`divide-border`)       |
| `ring-ring`                 | Focus ring                                       |

**Semantic status tokens** (`success`, `warning`, `danger`, `info`, plus
`copilot`, `subflow`, `accent-2`). Each family has six slots — use these
instead of raw shades everywhere, including badges and status dots:

| Slot              | Example            | Use                                        |
| ----------------- | ------------------ | ------------------------------------------ |
| DEFAULT           | `text-info`        | Text, icons, rings, outlines               |
| `solid`           | `bg-info-solid`    | Filled buttons/dots (theme-fixed, readable) |
| `solid-hover`     | `bg-info-solid-hover` | Hover for solid surfaces                 |
| `foreground`      | `text-info-foreground` | Text on `solid` backgrounds            |
| `soft`            | `bg-warning-soft`  | Subtle tinted backgrounds (theme-aware)    |
| `border`          | `border-danger-border` | Tinted borders                         |

`*-solid` and `*-foreground` are intentionally theme-**fixed** (identical in
light and dark); DEFAULT/`soft`/`border` adapt via `.dark`. Text on any solid
surface uses `text-on-solid` (`--on-solid`).

**Labels go on `soft`, never on a translucent `solid`.** DEFAULT carries the
label text, so it must clear 4.5:1 against both `bg-card` and its own
`*-soft` — the DEFAULTs in `globals.css` are tuned for exactly that, and
`src/__tests__/token-contrast.test.ts` recomputes the ratios from the CSS on
every run. A `bg-*-solid/20` wash looks similar but composites the *fixed*
`*-solid` over the card, which drags `text-success` down to ~3.6:1 in light
mode and is invisible to `.dark`; badge/label surfaces therefore use
`bg-*-soft text-*` (see `Badge`, `BoundaryPanel` role badges). Faint
`bg-*-solid/10` fills that keep the inherited card foreground are fine — the
rule is about pairing a *colored* DEFAULT label with a translucent fill.

**Domain token families:**

- `node-*` — graph node category fills (`bg-node-llm`,
  `border-node-llm-border`, … 13 kinds + `default`); mapping in
  `graphUtils.nodeTypeColor()`.
- `cat-1..6` — sub-flow category slots (DEFAULT/`soft`/`border`), used by
  `SUBFLOW_COLORS` in `lib/subflows.ts`.
- `chart-*`, `edge-*`, `canvas-dots` — chart grid/tooltip/series and canvas
  edge colors (`--edge-used`, `--edge-active`, `--edge-error`, …).

**Non-className color contexts** (SVG/inline styles):

- React Flow props (`markerEnd.color`, edge `style.stroke`, MiniMap
  `nodeColor`, `<Background color>`) accept plain `"var(--token)"` strings —
  React Flow applies them via inline styles/CSS custom properties.
- Recharts `stroke`/`fill` are SVG presentation attributes and cannot resolve
  `var()`. Use the hooks in `src/lib/theme/palette.ts`
  (`useChartPalette()`, `useEdgePalette()`, `useNodePalette()`), which resolve
  the current theme's tokens to `hsl(...)` strings (with hex fallbacks for
  SSR/jsdom) and re-render on theme change.

**Radius:** `--radius = 0.5rem`. Use `rounded-md` (controls), `rounded-lg`
(cards/panels), `rounded-full` (badges/dots).

**Elevation:** flat by default; `shadow-sm` for cards/header, `shadow-lg`/`xl`
for overlays only. Prefer borders over shadows for structure.

---

## 4. Typography

System font stack (Tailwind default). Scale:

| Use                     | Classes                                  |
| ----------------------- | ---------------------------------------- |
| Page title (h1)         | `text-xl font-semibold` (mobile) → `sm:text-2xl` |
| Section / card title    | `text-base font-semibold`                |
| Body                    | `text-sm`                                |
| Secondary / meta        | `text-xs text-muted-foreground`          |
| Micro-label / KPI label | `text-[11px] font-medium uppercase tracking-wide text-muted-foreground` |
| Numbers / IDs / code    | add `tabular-nums` / `font-mono`         |

Rules: one `h1` per page. Don't skip heading levels. Never convey meaning by
color alone — pair with text or an icon.

---

## 5. Spacing & layout grid

- **Spacing scale:** multiples of 4 (`gap-1/2/3/4/6`, `p-*`, `space-y-*`).
- **Page container:** every page's root wrapper uses responsive padding and a
  max width for readability on ultra-wide screens:
  ```tsx
  <div className="mx-auto w-full max-w-screen-2xl p-4 sm:p-6">…</div>
  ```
  (Full-bleed canvas pages — Live Graph, Studio — are exempt and manage their
  own height/scroll.)
- **Vertical rhythm:** stack sections with `space-y-6` (`space-y-4` on mobile).
- **Card grids:** always responsive, mobile-first — start at one column:
  ```tsx
  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">…</div>
  ```
  Never ship a bare `grid-cols-2/3/4` without smaller-screen fallbacks.
- **Side-by-side panels** stack on mobile: `flex flex-col lg:flex-row`.

---

## 6. Responsive rules

Tailwind breakpoints: `sm 640`, `md 768`, `lg 1024`, `xl 1280`, `2xl 1536`.

Mandatory:

1. **No fixed pixel widths on layout containers at mobile.** A `w-64` sidebar
   must be `hidden lg:block` (moved into the burger drawer on mobile) or become
   full-width (`w-full lg:w-64`).
2. **Multi-column → single column** below `lg` (content) / `sm` (KPI strips).
3. **Wide artifacts scroll inside their box, not the page.** Tables use the
   `Table` primitive (built-in `overflow-x-auto`). Graphs/diagrams sit in an
   `overflow-auto` container.
4. **Touch targets ≥ 40 px.** Use `Button size="md"` (h-9) or larger for primary
   mobile actions; `sm` (h-8) is acceptable for dense desktop toolbars.
5. **Tab bars / toolbars** that can overflow use `flex-nowrap overflow-x-auto`
   with `shrink-0` items.
6. Test every page at **360, 768, 1280 px**.

---

## 7. Navigation (grouped + responsive burger)

The navigation has three levels: a **group** is a heading, an **area** is one
sidebar entry, a **page** is a route. The pages of an area answer one question
together and are switched with the area tabs above the page. Labels are i18n
keys (§Req 9.7).

| Group       | Area           | Pages                                                                              |
| ----------- | -------------- | ---------------------------------------------------------------------------------- |
| **Start**   | Overview       | Overview                                                                           |
|             | Approvals      | Approvals (inbox), Approval rules                                                  |
| **Build**   | Studio         | Studio                                                                             |
|             | Flows          | Flows (registry, health, models, diff, release check), Triggers                    |
|             | Agents         | Agents (assessment, comparison, behaviour), Agent sessions, Assistants, Memory     |
|             | Quality        | Eval, User feedback, Optimizer (variants, SLO, autopilot), Rollouts (canary, A/B, shadow) |
| **Operate** | Runs           | Live Graph, History, Traces, Failure causes, Jobs                                  |
|             | Connections    | Providers, MCP & services                                                          |
|             | Costs & quotas | Cost, Limits, Tenants                                                              |
| **Govern**  | Security       | Red team & tool rules, Guardrails, PII Vault                                                    |
|             | Compliance     | Governance posture, Policies & reports, Audit log, Citation impact                         |

A new page joins an existing area; a new area needs a question no other area
answers. A page keeps its URL when it moves to another area.

`/overview` is the app's landing route: `/`
`redirect()`s to it, and the brand link in the header points at it. It is an
aggregator (§9 "Overview tiles") rather than a feature page, so it owns no tab.

The grouping, labels, and icons live in ONE source of truth —
`src/lib/nav.ts` (`NAV_GROUPS` / `NAV_ITEMS`) — consumed by the sidebar, drawer, area tabs,
command palette, and breadcrumbs so they never drift. Each item carries a
`lucide-react` icon. `src/__tests__/nav.test.tsx` fails when a page is missing there.

**Consolidation (Req 9.9):** feature pages that were separate top-level
destinations live as tabs inside their host page. `NavItem.tabs` in
`src/lib/nav.ts` lists them, so the ⌘K palette finds each tab. The old URLs are
server-side `redirect()` stubs, so bookmarks keep working: `/flow-diff`,
`/flows/health` and `/models` lead to `/flows`, `/agents/behaviour` to `/agents`,
`/shadow` to `/canary`, `/autopilot` to `/optimizer`, `/services` to `/mcp` and
`/provider-testing` to `/providers`. New features
should follow this pattern — prefer a tab on the owning page over a new nav
entry.

Behavior:

- **≥ `lg`:** a persistent, **collapsible + pinnable** left **sidebar**
  (`w-60` expanded ⇄ `w-16` icon-only), vertically scrollable, with the
  group headers (`text-[11px] uppercase tracking-wider text-muted-foreground`)
  and one icon + label link per area.
  The Approvals entry shows how many decisions wait. Collapse state is persisted
  (`localStorage: aiperator_sidebar_collapsed`); collapsed links show the label
  via `title`/`aria-label`. Width animates (`transition-[width]`,
  reduced-motion aware).
- **< `lg`:** the sidebar is hidden; a **burger button** in the header opens it
  as an animated overlay **drawer** (`w-72 max-w-[85vw]`, slide-in + backdrop
  fade) with a dimmed backdrop. It lists the pages of each area as well.
- **Area tabs** (`components/shell/AreaTabs`): the pages of the current area as a
  scrollable strip of links above `<main>`; hidden for an area with one page. They
  are routes, so they are links in a `<nav>`, not ARIA tabs.
- **Active link:** `bg-accent/10 text-foreground` with a `text-accent` icon; inactive:
  `text-muted-foreground hover:bg-muted hover:text-foreground`. Set
  `aria-current="page"` on the page and `aria-current="true"` on its area.
- **Drawer a11y (implemented):** `role="dialog" aria-modal="true"`, a real
  `Tab` **focus trap** + background **scroll-lock** (`useModalBehavior`), closes
  on backdrop click, `Escape`, and route change; focus moves into the drawer on
  open and returns to the burger on close. Burger has `aria-label`,
  `aria-expanded`, `aria-controls`.
- **Breadcrumbs:** a compact "Area ▸ Page" trail (from `src/lib/nav.ts`) in the
  header on `md`+ (`Breadcrumbs` component).
- **⌘K command palette:** global `⌘K`/`Ctrl-K` (and a header search trigger)
  opens a fuzzy launcher over every page and tab, every flow (opens it in Studio) and
  the settings actions (§8).

Header (always visible): burger (mobile only) + brand + breadcrumb (md+) on the
left; ⌘K trigger and the settings menu (role, theme, density, language,
sign-out) on the right. On the narrowest screens the ⌘K trigger becomes an icon
button — the header never overflows at 360 px. NOTE: visibility toggles that must hide a `Button`/`Badge` go on a
wrapper element, because those primitives hardcode `inline-flex`, which a plain
`hidden` utility cannot override.

---

## 8. Component catalog (`@/lib/ui`)

Import from `@/lib/ui` (or the correct relative path). Do not re-implement.

### Button
`variant`: `primary` (main/confirm/save/publish) · `secondary` (neutral
alternative) · `destructive` (delete/deny/erase) · `outline` (neutral, on
surfaces) · `ghost` (subtle/icon/toolbar). `size`: `sm` (dense desktop) ·
`md` (default, mobile primary) · `lg`. Props: `loading` (spinner + disabled),
`icon`. Renders a real `<button>` with focus ring; add `type="button"` inside
forms unless it is the submit.

### Badge
`variant`: `default` · `secondary` · `outline` · `success` · `warning` ·
`destructive`. For status/labels only. Green=success, amber=warning,
red=destructive, neutral=secondary/outline. The coloured variants pair
`bg-*-soft` with `text-*` — never a translucent `bg-*-solid/NN` (§3), because
12 px labels need the token's 4.5:1 ratio.

### Card / CardHeader / CardTitle / CardContent
The standard content container (`rounded-lg border border-border bg-card
shadow-sm`, padded unless `noPadding`). Use for KPI tiles, grouped content.

### Panel
Section container with an optional `heading` and its own scroll area — use for
sidebars/framed regions.

### Table / TableHead / TableBody / TableRow / TableHeaderCell / TableCell
All tabular data. Includes `overflow-x-auto`, header styling, row hover, and a
`caption`. Keep only semantic extras on cells (`text-right`, `tabular-nums`,
`whitespace-nowrap`).

### Tabs / TabsList / TabsTrigger / TabsContent
In-page view switching. Controlled (`value`/`onValueChange`) or uncontrolled
(`defaultValue`). Roving-tabindex + arrow-key/`Enter`/`Space` support built in.

### Dialog
Modal with a real `Tab` **focus trap**, background **scroll-lock**, focus
restoration, `Escape`-to-close, backdrop-click close, an enter/exit animation
(reduced-motion aware), and ARIA (`role="dialog" aria-modal`). Props: `open`,
`onClose`, `title`, optional `description`.

### CommandPalette (⌘K)
Fuzzy-search launcher over a set of destinations/actions. ARIA combobox +
listbox with `aria-activedescendant`; `↑`/`↓`/`Home`/`End`/`Enter` keyboard nav;
focus trap + scroll-lock + animation. Generic `CommandItem[]` (`id`, `label`,
`hint?`, `group?`, `icon?`); the dashboard feeds it `NAV_ITEMS`. Mounted once in
the dashboard layout and toggled by global `⌘K`.

### useModalBehavior / usePresence (hooks)
`useModalBehavior({ open, onClose, containerRef, initialFocusRef? })` — the
shared overlay behavior (focus trap + scroll-lock + `Escape` + focus restore).
`usePresence(open, ms)` — keeps a node mounted through its exit transition for
enter/exit animation. Pair transitions with `motion-reduce:transition-none`.

### Skeleton / SkeletonBlock
Loading placeholders (already `animate-pulse bg-muted rounded-md`). Use in every
`loading.tsx` and inline loading region. `SkeletonBlock lines={n}` for text.

### EmptyState
First-run / no-data placeholder (`border-dashed border-border bg-card` card).
Props: `icon` (a `LucideIcon`, rendered in a muted circle, `aria-hidden`),
`title` (required, one short sentence), `description` (optional, what to do
next), `action` (optional `ReactNode` — a `Button` or `Link` to the primary
next step). Use it whenever a list, panel, or canvas would otherwise render
blank — see §9 "Empty state & First-Run".

### Toast (ToastProvider / useToast)
Transient feedback for mutations (save/delete/errors). `variant`: `default` ·
`success` · `warning` · `destructive`. Prefer a toast over an inline banner for
one-off action results.

---

## 9. Patterns

**Page shell**

```tsx
export default function ExamplePage() {
  const query = useBackendQuery<Example>("/monitoring/example");
  return (
    <PageShell page="/example" actions={/* <Button/>s for the whole page */}>
      <QueryState query={query}>{(data) => /* <Card/>, <Table/>, grids */}</QueryState>
    </PageShell>
  );
}
```

`PageShell` renders the width, the padding and the only `<h1>`. Title and
description default to the page's navigation label and hint; pass `title` where
that is too short. `QueryState` renders loading, error with retry, and data.
Studio and Live Graph fill the screen and have their own frame.

**Loading (`loading.tsx`)** — Skeletons mirroring the real layout, wrapped with
`aria-busy` + `aria-label`.

**Empty state & First-Run** — never render a blank container: use the
`<EmptyState/>` primitive (§8) with a concrete `title`, a `description` that
names the next step, and an `action` when one exists. The guided first-run
lives on `/graph`: while no execution events exist it shows an `EmptyState`
that links to Studio (send a request) and Providers (configure a key) instead
of an empty canvas. Data-list empties (approvals, flows, provider keys) use
the same primitive without a first-run funnel.

**Tabbed consolidation pages** — when a page hosts several views of one
domain (e.g. `/cost`, `/providers`, `/flows`), list the tabs in `src/lib/nav.ts`
and render `<PageTabs page="/flows" panels={{ registry: () => <Panel/>, … }}/>`.
Only the active panel is mounted, so inactive ones issue no queries. The active
tab is kept in `?tab=<id>`; redirect stubs map removed routes onto the correct tab. Heavy panels load via `next/dynamic` (`ssr: false`). Panel bodies
keep their own `<h2>` — the page `<h1>`/breadcrumb stays the host route.

**Evaluation**: test cases, their form and the history of a flow are the components in `components/eval/` with the
hooks in `hooks/useEval.ts`. The eval page, the evaluation of an agent and the user feedback share them; do not
build a second case form.

**Overview tiles** (`/overview`) — the landing page aggregates one read-only
card per backend surface (readiness, approvals, agents, failed runs, posture, flow health,
providers, MCP, usage) instead of duplicating their dashboards. Every tile is
the same generic `Tile<T>`: an `<h2>` title with a `<Link>` to the owning page,
and a query body — so a tile is a pointer, never a second editing
UI. Each tile degrades on its own: pending → `aria-busy` + `<SkeletonBlock/>`,
error → `<EmptyState/>` naming the cause (401/403 vs 404 vs unreachable, since
an optional service being undeployed is not an outage), empty →
`<EmptyState/>`. One tile failing must never blank the page, and each tile
polls on its own interval so a slow endpoint cannot stall the rest.

**Attention strip** (`/overview`): lists what needs a person now, taken from the
answers of the tiles. It says that nothing is open only when every source answered.

**Error**: `<LoadError message onRetry?/>` for data that could not be loaded (`action` for something that could not be saved or started)
(`QueryState` uses it). Never show the empty state of a list that failed to load:
"nothing is waiting" would be false. Route-level `error.tsx` for uncaught render errors.

**Forms** — every control has an accessible name (wrapping `<label>`,
`htmlFor`, or `aria-label`). Inputs/selects/textareas use
`border-border bg-background` and a **consistent token focus ring**
(`focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`) —
never a color-only `focus:border-*` change or a bespoke `blue-*`/`purple-*`
shade, and never a bare `focus:outline-none` without a replacement ring. Actions
are right-aligned; destructive actions separated.

---

## 10. Accessibility checklist (per screen)

- [ ] Semantic landmarks: one `<h1>`, `<nav>`, `<main>`.
- [ ] All interactive elements are real `button`/`a`/inputs with labels.
- [ ] Visible focus ring (`focus-visible:ring-ring`) — never remove outlines.
- [ ] Keyboard: everything reachable and operable; drawer/dialog trap + `Escape`.
- [ ] Status not by color alone (add text/icon).
- [ ] Images/icons: `alt` or `aria-hidden`.
- [ ] Contrast ≥ 4.5:1 (body) / 3:1 (large) — the token DEFAULTs guarantee it
  for text and label surfaces, and `src/__tests__/token-contrast.test.ts`
  fails if a palette change breaks that. The check covers the tokens, not
  bespoke combinations: anything off-token (a translucent `*-solid/NN` wash,
  a hardcoded shade) is on you — run the axe sweep (`e2e/a11y-sweep.spec.ts`).

---

## 11. Motion

Subtle and fast. `transition-colors` on hover/active; `transition`/
`transition-transform`/`transition-opacity` for overlays (drawer slide, dialog
& palette fade+zoom, sidebar width); `animate-pulse` for skeletons;
`animate-spin` for spinners. Durations ≤ 200 ms.

**Reduced motion is honoured:** every transition/animation carries a
`motion-reduce:transition-none` / `motion-reduce:animate-none` variant (the
`Skeleton` and the loading spinner included), so users with
`prefers-reduced-motion: reduce` get instant, non-animated state changes.

**Route transitions:** `(dashboard)/template.tsx` wraps each page in
`.animate-route-in` (a short fade/slide, reduced-motion aware), giving every
navigation a subtle entrance without per-page code.

### Density (comfortable / compact)

A user-toggleable **density** (`DensityProvider`, header toggle, persisted; set
`data-density` on `<html>`, applied pre-paint) flips CSS tokens so data-dense
surfaces tighten for power users without per-component edits:

| Token           | comfortable | compact  | consumed by             |
| --------------- | ----------- | -------- | ----------------------- |
| `--ui-card-p`   | `1rem`      | `0.625rem` | `Card` padding        |
| `--ui-cell-py`  | `0.5rem`    | `0.25rem`  | `Table` cell padding  |
| `--ui-cell-h`   | `2.5rem`    | `2rem`     | `Table` header height |

Build new dense surfaces to read these vars (`p-[var(--ui-card-p)]`, …) rather
than hardcoding padding, so they respond to the toggle for free.

---

## 12. Do / Don't

**Do**
- Compose from `@/lib/ui`; use semantic tokens; make grids mobile-first; label
  everything; test at 360/768/1280.

**Don't**
- Hand-roll buttons/tables/badges; use `bg-white`/`gray-*`/hex colors; ship a
  fixed multi-column grid with no mobile fallback; put a fixed-width sidebar in
  the mobile flow; convey state by color only; remove focus outlines.

---

## 13. Compliance & enforcement

- A file may reference raw `gray-*`/`bg-white` **only** for an intentional
  accent that has no token equivalent (rare — e.g. a status dot); prefer a
  `Badge`/token.
- New pages start from the **Page shell** (§9).
- CI gates: `bun run --filter @atf/control typecheck`, `bun run --filter @atf/control test`, and `bun run --filter @atf/control build` must pass. Verify the
  three responsive checkpoints before merging UI changes.

---

## 14. Implemented shell features

The full SOTA interaction + tooling layer is implemented and enforced:

- Real `Tab` **focus trap** + background **scroll-lock** + focus restore in
  `Dialog`, the mobile drawer, and the command palette (`useModalBehavior`).
- **Enter/exit animations** (drawer slide, dialog/palette fade+zoom, sidebar
  width) and **route transitions** (`template.tsx`), all `prefers-reduced-motion`
  aware.
- **⌘K command palette**, header **breadcrumbs**, a **collapsible/pinnable**
  desktop icon sidebar (persisted), and a **density** toggle
  (comfortable/compact, persisted) — all driven by one nav/token source.
- Automated accessibility suites: axe-core checks the shell and sweeps the
  current dashboard routes in `e2e/a11y-responsive.spec.ts` and `e2e/a11y-sweep.spec.ts` (the
  third-party React Flow canvas is the documented exclusion). The Control end-to-end and axe accessibility suites run in CI (job control-e2e).
- Visual-regression snapshots of the shell (sidebar, command palette, mobile drawer) are
  available through `e2e/visual.spec.ts`, with baselines in
  `e2e/visual.spec.ts-snapshots/`. They are likewise an explicit local/release check rather
  than a default CI gate.
- **Unit tests** (vitest) for the palette, breadcrumbs, modal behavior, and density.

**Repository CI gates:** `tsc --noEmit`, `vitest`, `next build`, and the `control-e2e` job
(Control E2E and a11y, including the full-page axe sweep). Visual-regression specs are excluded
from CI (their baselines are recorded on macOS); run them locally with `test:e2e` and inspect
visual diffs for UI changes.

Truly optional future ideas (not gaps): cross-platform visual baselines
(Docker/Chromatic), and per-component axe assertions in unit tests.
