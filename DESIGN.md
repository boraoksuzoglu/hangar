# Hangar design system

This is the reference for how the Hangar panel looks and behaves. It describes the design that exists in the code today; it does not propose a new one. Every token, value and component below comes from the panel source:

- [`apps/panel/src/index.css`](apps/panel/src/index.css): tokens, utilities, base styles, motion
- [`apps/panel/src/components/ui/`](apps/panel/src/components/ui/index.ts): the component library
- [`apps/panel/src/lib/theme.tsx`](apps/panel/src/lib/theme.tsx): the light/dark theme and glow helpers
- [`apps/panel/src/components/brands.tsx`](apps/panel/src/components/brands.tsx): brand logos
- [`apps/panel/src/components/CodeBlock.tsx`](apps/panel/src/components/CodeBlock.tsx), [`CodeEditor.tsx`](apps/panel/src/components/CodeEditor.tsx), [`KeyValueEditor.tsx`](apps/panel/src/components/KeyValueEditor.tsx): shared editors
- [`apps/panel/index.html`](apps/panel/index.html): the theme script that runs before the first paint, and the favicon

**Rule zero:** use what exists. If the panel already has a component for a job, use it, and extend it when it falls short. Don't write a second one. If the code and this document disagree, the code wins: fix this document in the same pull request.

Humans and AI agents alike: read this before any UI change (see [AGENTS.md](AGENTS.md)).

## Contents

- [Look and feel](#look-and-feel)
- [Themes](#themes)
- [Colour tokens](#colour-tokens)
- [Tailwind utilities from the tokens](#tailwind-utilities-from-the-tokens)
- [Corner radius](#corner-radius)
- [Elevation: glass, shadows and glow](#elevation-glass-shadows-and-glow)
- [Typography](#typography)
- [Spacing and layout](#spacing-and-layout)
- [Components](#components)
- [Layout patterns](#layout-patterns)
- [Interaction patterns](#interaction-patterns)
- [Icons and brand logos](#icons-and-brand-logos)
- [Motion](#motion)
- [Responsive rules](#responsive-rules)
- [Accessibility](#accessibility)
- [Copy and language](#copy-and-language)
- [Anti-patterns](#anti-patterns)
- [Checklist for UI changes](#checklist-for-ui-changes)

## Look and feel

Hangar is quiet, dark and precise, with one bright accent:

- **Two themes.** _Hangar Night_ (dark) is the default. _Hangar Day_ (light) has a paper background, white glass and dark ink.
- **Glass surfaces.** Cards, menus and dialogs are translucent layers with a 1 px hairline border, a 1 px top highlight and a soft shadow, over an ambient background (`.hangar-bg`): a dotted floor, soft coloured lights and a vignette.
- **One accent, acid lime** (`#cdf25f`). It marks primary actions, the active state, healthy status and focus. Use it sparingly; it is not a background colour for large areas.
- **Light page titles and big thin numbers.** Page titles are `font-light`, and metrics use the `num` utility (weight 250, tabular figures).
- **Pills for controls.** Inputs, buttons, tab bars, chips and status are pill-shaped. Containers have large, concentric radii.
- **Coloured glows.** Status dots, active rails and the primary button glow softly in their own colour. The glow is weaker in the light theme.

## Themes

- The theme lives on `<html>` as `data-theme="dark|light"`. The dark theme also gets the `dark` class.
- Two Tailwind custom variants follow it: `dark:` applies only in the dark theme and `light:` only in the light theme.
- The choice is stored per browser in `localStorage` under `hangar-theme`: `light`, `dark`, or absent for "system".
- `index.html` applies the theme before the first paint, so it never flashes. [`theme.tsx`](apps/panel/src/lib/theme.tsx) keeps it applied afterwards: on a system change, a change in another tab, or `setThemePref()`.
- Users switch with `ThemeSwitch` (system / light / dark), which appears in the account menu, the mobile drawer and the Account page.
- The public status page (`/status`) always follows the system setting. Use `useSystemTheme()` for any other page that must do the same.
- `meta[name=theme-color]` is `#050607` (dark) or `#f4f5f0` (light).

**Every screen must work in both themes.** Colours come from tokens, never from hard-coded white, black or hex values. A white-alpha layer is a `--surface-*`, a scrim is `--overlay`, and so on.

## Colour tokens

All tokens are CSS custom properties. Dark values are on `:root`; light values on `:root[data-theme='light']`. Use them as `var(--token)`, as Tailwind arbitrary values (`text-[var(--muted)]`, `bg-[var(--bad)]/10`), or through the [utilities](#tailwind-utilities-from-the-tokens) below.

### Page, text and lines

| Token           | Dark                    | Light                 | Use                                                  |
| --------------- | ----------------------- | --------------------- | ---------------------------------------------------- |
| `--bg`          | `#050607`               | `#f4f5f0`             | Page background                                      |
| `--panel`       | `rgb(255 255 255/.035)` | `rgb(24 30 16/.03)`   | Faint panel fill (`bg-panel`)                        |
| `--panel-2`     | `rgb(255 255 255/.065)` | `rgb(24 30 16/.05)`   | Slightly stronger panel fill (`bg-panel-2`)          |
| `--panel-solid` | `#0e1011`               | `#ffffff`             | Opaque surface (native `<option>` background)        |
| `--line`        | `rgb(255 255 255/.085)` | `rgb(24 30 16/.1)`    | Hairline borders and dividers (`border-line`)        |
| `--line-strong` | `rgb(255 255 255/.16)`  | `rgb(24 30 16/.2)`    | Hover borders, borders of floating glass, separators |
| `--text`        | `#eef1ec`               | `#15180f`             | Body text                                            |
| `--text-strong` | `#ffffff`               | `#070806`             | Hovered and emphasised text (`text-strong`)          |
| `--muted`       | `#8b928e`               | `#5c625b`             | Secondary text, hints, inactive tabs (`text-muted`)  |
| `--placeholder` | `rgb(255 255 255/.28)`  | `rgb(24 30 16/.42)`   | Input placeholders                                   |
| `--selection`   | `rgb(205 242 95/.3)`    | `rgb(180 222 60/.45)` | Text selection                                       |

### Accent

| Token           | Dark      | Light     | Use                                                    |
| --------------- | --------- | --------- | ------------------------------------------------------ |
| `--accent`      | `#cdf25f` | `#c6ee48` | Accent **fill**: primary button, switch on, focus ring |
| `--accent-ink`  | `#0b0d06` | `#0b0d06` | Text and icons **on** an accent fill                   |
| `--accent-text` | `#cdf25f` | `#4a6b00` | Accent-coloured **words** (deeper olive in light)      |
| `--accent-line` | `#cdf25f` | `#6b8f12` | Accent **borders, rails and strokes**                  |
| `--cyan`        | `#5ee6e6` | `#0b7480` | Secondary hue: info notices, RAM gauge                 |

The Tailwind brand scale (`--color-brand-50/400/500/600/700`: `#f6fde4`, `#e1fb8c`, `#cdf25f`, `#c0ea45`, `#a8d12c`) is the raw lime. Prefer the semantic `--accent*` tokens; they adapt to the theme.

### Status

| Token                         | Dark                  | Light                 | Use                                            |
| ----------------------------- | --------------------- | --------------------- | ---------------------------------------------- |
| `--ok`                        | `#cdf25f`             | `#3f7a0a`             | Running, healthy, success                      |
| `--warn`                      | `#f5b942`             | `#9a5b00`             | In progress, attention, unsaved changes        |
| `--bad`                       | `#ff5d5d`             | `#c4281f`             | Error, failed, destructive                     |
| `--idle`                      | `#6b716e`             | `#8a908b`             | Stopped or unknown                             |
| `--bad-text` / `--bad-strong` | `#ffb3b3` / `#ff9a9a` | `#b42318` / `#b42318` | Words on a tinted error box; danger menu items |
| `--warn-text`                 | `#fcd34d`             | `#8a5200`             | Words on a tinted warning box                  |

Tinted boxes use the status colour at low alpha: `border-[var(--bad)]/30 bg-[var(--bad)]/[0.08] text-[var(--bad-text)]` (see `ErrorBox`, `Notice`).

### Surfaces (layers over a surface)

`--surface-0` … `--surface-4` are translucent layers for hover rows, chips, tracks and icon tiles, from faintest to strongest:

| Token         | Dark                    | Light                |
| ------------- | ----------------------- | -------------------- |
| `--surface-0` | `rgb(255 255 255/.025)` | `rgb(24 30 16/.025)` |
| `--surface-1` | `rgb(255 255 255/.04)`  | `rgb(24 30 16/.035)` |
| `--surface-2` | `rgb(255 255 255/.055)` | `rgb(24 30 16/.05)`  |
| `--surface-3` | `rgb(255 255 255/.075)` | `rgb(24 30 16/.07)`  |
| `--surface-4` | `rgb(255 255 255/.1)`   | `rgb(24 30 16/.09)`  |

How they are used:

- `bg-surface-2` is the resting fill of a secondary button or an icon tile, with `hover:bg-surface-4` on hover.
- `hover:bg-surface-3` is the hover fill of menu items and icon buttons.
- `hover:bg-surface-0` is the hover fill of option cards and side-nav rows.
- `bg-surface-1` fills status pills and segmented controls.

### Controls, focus, tabs and code

| Token                                   | Dark                                 | Light                                        | Use                                                                    |
| --------------------------------------- | ------------------------------------ | -------------------------------------------- | ---------------------------------------------------------------------- |
| `--input-bg` / `--input-bg-focus`       | `rgb(255 255 255/.04)` / `/.06`      | `#ffffff` / `#ffffff`                        | Inputs, selects, textareas                                             |
| `--focus-border`                        | `rgb(205 242 95/.6)`                 | `#6b8f12`                                    | Input border on focus                                                  |
| `--focus-halo`                          | `rgb(205 242 95/.1)`                 | `rgb(107 143 18/.2)`                         | 4 px halo around a focused input                                       |
| `--focus-ring`                          | `rgb(205 242 95/.25)`                | `rgb(74 107 0/.45)`                          | `focus-visible:ring-4` on custom controls                              |
| `--tab-active-bg` / `--tab-active-text` | `#ffffff` / `#000000`                | `#15180f` / `#ffffff`                        | The selected tab or segment (`bg-tab text-tab-ink`): inverted          |
| `--tab-active-shadow`                   | white glow                           | dark soft shadow                             | Shadow of the selected tab                                             |
| `--code-bg` / `--code-bg-strong`        | `rgb(0 0 0/.3)` / `/.4`              | `rgb(24 30 16/.04)` / `/.045`                | Code blocks, copy fields (`bg-code`), logs and bars (`bg-code-strong`) |
| `--knob` / `--knob-shadow` / `--track`  | `rgb(255 255 255/.7)` / none / `/.1` | `#ffffff` / soft shadow / `rgb(24 30 16/.1)` | Switch knob, tracks, the loading ring's track                          |
| `--overlay`                             | `rgb(0 0 0/.6)`                      | `rgb(30 36 24/.3)`                           | Scrim behind dialogs (`bg-overlay`)                                    |
| `--scrollbar`                           | `rgb(255 255 255/.15)`               | `rgb(24 30 16/.22)`                          | Thin scrollbars                                                        |
| `--skeleton-a` / `--skeleton-b`         | `rgb(255 255 255/.045)` / `/.09`     | `rgb(24 30 16/.05)` / `/.09`                 | Skeleton shimmer                                                       |
| `--highlight`                           | `inset 0 1px 0 rgb(255 255 255/.06)` | `inset 0 1px 0 rgb(255 255 255/.8)`          | The 1 px top light on tiles and chips                                  |

### Syntax colours

The code editor and read-only code blocks share `--syn-keyword`, `--syn-string`, `--syn-number`, `--syn-comment` (italic), `--syn-function`, `--syn-type`, `--syn-property`, `--syn-punct`, `--syn-regexp`, `--syn-tag` and `--syn-attr`. They are exposed as `.syn-*` classes for `CodeBlock` and mapped in `syntax.ts` for CodeMirror. In dark they are pastel (keyword `#c4a7ff`, string `#a8e06a`, function `#5ee6e6`); in light they are deep (keyword `#6d28d9`, string `#3f7a0a`, function `#0b6f7a`).

### Charts, maps and ambient background

These tokens are for specific visualisations; don't use them for general UI:

- **Ambient background:** `--bg-glow-1/2/3`, `--bg-dots`, `--bg-vignette`.
- **Overview map and group canvas:** `--map-*` (nodes, rings, core, plate, sweep, ticks, satellite, uptime) and `--canvas-dot`.
- **Gauges:** `--gauge-track`, `--gauge-knob`, and the gradients `--gauge-cpu-a/b`, `--gauge-ram-a/b`, `--gauge-disk-a/b`.
- **Charts:** `--chart-grid`, `--chart-cursor`, `--chart-dot-ring`.
- **Groups:** `--group`, the neutral colour that identifies a group.

### Identity colours (hard-coded on purpose)

- `KIND_COLOR` in `components/ui/` gives each kind of resource its glow: `supabase: '#338ced'`, `app: '#e76624'`, `service: '#00a888'`. Use it as the fallback of `brandGlow()`.
- Brand logos keep their brand colour (see [Icons and brand logos](#icons-and-brand-logos)).
- `Logo` uses its own lime gradient (`#e9ff9e` → `#9fd62a`) on `#0c0e0f`, the same in both themes.

## Tailwind utilities from the tokens

`index.css` maps the tokens to Tailwind (v4, `@theme` / `@utility`):

| Utility                                                                                                                                                                   | Means                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `bg-surface-0` … `bg-surface-4` (and `hover:`)                                                                                                                            | `--surface-*`                                                                                                       |
| `text-strong`                                                                                                                                                             | `--text-strong`                                                                                                     |
| `text-muted`                                                                                                                                                              | `--muted`                                                                                                           |
| `bg-panel`, `bg-panel-2`                                                                                                                                                  | `--panel`, `--panel-2`                                                                                              |
| `border-line`                                                                                                                                                             | `border-color: var(--line)`                                                                                         |
| `bg-code`, `bg-code-strong`                                                                                                                                               | `--code-bg`, `--code-bg-strong`                                                                                     |
| `bg-overlay`                                                                                                                                                              | `--overlay`                                                                                                         |
| `bg-tab`, `text-tab-ink`                                                                                                                                                  | `--tab-active-bg`, `--tab-active-text`                                                                              |
| `bg-brand-500` etc.                                                                                                                                                       | the raw lime scale (prefer `--accent`)                                                                              |
| `glass`                                                                                                                                                                   | card and panel surface: `--glass-bg`, `--line` border, highlight, `--shadow-card`, 18 px blur                       |
| `glass-strong`                                                                                                                                                            | floating surface (dialogs, menus, SaveBar): `--glass-strong-bg`, `--line-strong` border, `--shadow-pop`, 24 px blur |
| `num`                                                                                                                                                                     | big thin numbers: weight 250, tabular figures, `-0.035em` tracking                                                  |
| `eyebrow`                                                                                                                                                                 | 11 px uppercase label, `0.08em` tracking, `--muted`                                                                 |
| `rounded-pill`, `rounded-control`, `rounded-control-sm`, `rounded-row`, `rounded-inner`, `rounded-panel`, `rounded-card`, `rounded-sheet`, `rounded-tile`, `rounded-code` | the [radius scale](#corner-radius); side variants work too (`rounded-t-sheet`, `rounded-r-control-sm`)              |
| `font-sans`, `font-mono`                                                                                                                                                  | Manrope Variable; the system monospace stack                                                                        |

## Corner radius

One scale, defined in `index.css` (`@theme static`). Use these tokens, never ad-hoc values such as `rounded-lg`, `rounded-xl` or `rounded-[10px]`. The panel uses no Tailwind default radii; the only ad-hoc value is `rounded-[3px]` on the thin uptime bars of the status page and the Overview.

| Token                 | Value    | Use                                                                                                                 |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `--radius-control`    | `9999px` | **Controls are pills:** inputs, selects, buttons, `CopyField`, search, tab bars, segmented controls, the header nav |
| `--radius-control-sm` | `9999px` | Tabs inside a tab bar, icon buttons (`h-7`/`h-8`), compact inputs                                                   |
| `--radius-pill`       | `9999px` | Chips, badges, status pills, choice chips (`rounded-full` for dots, avatars, switches, bars)                        |
| `--radius-code`       | `6px`    | Inline code tokens, `<kbd>` keys                                                                                    |
| `--radius-row`        | `12px`   | Things that are **not** controls: menu items, list rows, mono value boxes, tooltips                                 |
| `--radius-inner`      | `16px`   | Surfaces nested in a card or dialog: notices, code blocks, logs, sub-panels, option cards; **textareas**            |
| `--radius-panel`      | `18px`   | Small floating surfaces: menus, popovers, canvas nodes                                                              |
| `--radius-card`       | `24px`   | Cards and glass panels, the SaveBar                                                                                 |
| `--radius-sheet`      | `28px`   | Modals, the command palette, the mobile drawer, bottom sheets (top corners only on phones)                          |
| `--radius-tile`       | `32%`    | Icon tiles: the same squircle shape at every size                                                                   |

Rules:

- **Controls are pill-shaped.** This was a deliberate choice by the project owner; 12 px "rounded rectangle" controls were tried and rejected. `--radius-control` changes every control at once.
- **Textareas use `--radius-inner`**, because a pill would cut into their lines. The base styles already do this.
- **Nested corners are concentric:** an inner radius is the outer radius minus the padding between them. Examples: menu 18 − `p-1.5` → item 12; dialog 28 − `p-3` → row 16.

## Elevation: glass, shadows and glow

| Token                                                            | Use                                                              |
| ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| `--glass-bg`, `--glass-highlight`, `--shadow-card`               | `glass`: cards and panels                                        |
| `--glass-strong-bg`, `--glass-strong-highlight`, `--shadow-pop`  | `glass-strong`: dialogs, menus, command palette                  |
| `--shadow-float`                                                 | The SaveBar and other bars floating over content                 |
| `--shadow-node`, `--shadow-node-hover`, `--shadow-node-selected` | Canvas nodes (Overview, group canvas)                            |
| `--shadow-primary`                                               | The primary button: accent ring plus accent glow                 |
| `--shadow-danger`                                                | The danger button                                                |
| `--shadow-avatar`                                                | The account avatar                                               |
| `--glow-strength`                                                | How strongly dots, bars and rings glow: `100%` dark, `35%` light |

Coloured glows always go through `--glow-strength`, so they soften in the light theme:

```tsx
import { glow, glowColor } from '../../lib/theme.tsx';

<span style={{ background: color, boxShadow: glow(color) }} />            // 0 0 10px <color, mixed>
<span className="shadow-[0_0_10px_color-mix(in_srgb,var(--warn)_var(--glow-strength),transparent)]" />
```

In the dark theme, depth comes from glass, blur and glow. In the light theme it comes from white glass and soft dark shadows. Don't add borders darker than `--line-strong`.

## Typography

- **Typeface:** Manrope Variable (`@fontsource-variable/manrope`, bundled, OFL), set as `--font-sans`, with the system UI stack as fallback. The body enables stylistic set `ss01` and uses `letter-spacing: -0.005em`, with antialiasing on.
- **Monospace:** `ui-monospace, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace` (`font-mono`). Use it for code, logs, keys, URLs inside copy fields and file names.
- **Headings:** `h1` has `letter-spacing: -0.03em`.

| Role                                  | Classes                                                                                                   |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Overview hero title                   | `text-[38px]` / `text-[44px] leading-[1.02] font-light tracking-tight`                                    |
| Page title                            | `text-4xl font-light tracking-tight` (Settings and Account: `text-3xl sm:text-4xl font-light`)            |
| Card title (entity cards)             | `text-[17px] font-semibold tracking-tight`                                                                |
| Section title                         | `text-[15px] font-semibold tracking-tight` (`SettingsSection`, `EmptyState`)                              |
| Dialog title                          | `text-lg font-semibold tracking-tight`                                                                    |
| Body, buttons, inputs, menu items     | `text-sm` (14 px); inputs are 14 px through the base styles                                               |
| Field label                           | `text-[13px] font-medium`                                                                                 |
| Secondary line under a title          | `text-sm text-muted` or `text-[13px] text-muted`                                                          |
| Hints, meta, pills, chips             | `text-xs` (12 px), usually `text-muted`                                                                   |
| Eyebrow (group labels, metric labels) | `eyebrow` (11 px, uppercase, `0.08em`)                                                                    |
| Big metric                            | `num text-[34px] leading-none`, with the unit in `text-sm text-muted`                                     |
| Code block / log / code bar title     | `font-mono text-[12px] leading-[1.65]` / `font-mono text-[11.5px]` / `font-mono text-[11.5px] text-muted` |

Weights:

- 250 is only for `num`.
- `font-light` (300) is for page titles.
- `font-medium` (500) is for labels, the active tab, buttons and emphasis.
- `font-semibold` (600) is for card, section and dialog titles and the primary button.
- Avoid `font-bold`.

## Spacing and layout

- **Frame:** header and page share one frame: `mx-auto w-full max-w-7xl` (1280 px). The Overview map and the group canvas use the full width.
- **Page padding:** `px-3 sm:px-4 lg:px-8`, and `pt-4 pb-16 sm:pt-8` below the sticky header.
- **Vertical rhythm:**
  - a page is a `space-y-6` stack;
  - a settings page is a `SettingsStack` (`space-y-10`, with a hairline and `pt-10` between sections);
  - fields inside a card are `space-y-4`;
  - a label, its input and its hint are `space-y-1.5`.
- **Cards:** `p-5`, or `p-5 sm:p-6` for settings cards. Entity cards (`TelemetryCard`) sit in `grid gap-4 sm:grid-cols-2 lg:grid-cols-3`.
- **Gaps:**
  - groups of buttons: `gap-2`;
  - chips: `gap-1.5`;
  - icon plus text: `gap-2` to `gap-3`;
  - a header row: `flex flex-wrap items-end justify-between gap-3`.
- **Controls:**
  - a button is `px-4 py-1.5 text-sm`, and a compact one `!px-3 !py-1 !text-[13px]`;
  - an input is `padding: 9px 12px`;
  - icon buttons are `h-8 w-8` (`h-7 w-7` inside inputs);
  - a status pill is `px-2.5 py-1 text-xs`;
  - a chip is `px-3 py-1 text-xs`.
- **Grid children shrink.** The base styles set `min-width: 0` on every `.grid` child, so long code, URLs and tables never push a page wider than the screen. In flex rows, add `min-w-0` and `truncate` yourself.

## Components

Import from `components/ui/index.ts` unless noted. The examples use react-i18next's `t()` for text, because every user-facing string goes through i18n (see [Copy and language](#copy-and-language)). For brevity they write keys as `<namespace>.<key>`; in the code a component takes its namespaces from the hook and uses the `ns:` prefix only for another one:

```tsx
const { t } = useTranslation(['projects', 'common']);
t('list.new'); // projects namespace
t('common:actions.save'); // another namespace
```

### Buttons: `Button`, `buttonClass`

Four variants: `primary`, `secondary` (the default), `danger` and `ghost`. `loading` shows a spinner and disables the button. Buttons never wrap their text (`whitespace-nowrap`).

| Variant     | Look                                                 | When                                                                             |
| ----------- | ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| `primary`   | Accent fill, `--accent-ink` text, `--shadow-primary` | The one main action of a view ("+ New project", "Save", "Deploy"). One per area. |
| `secondary` | `bg-surface-2`, hairline border                      | Other actions                                                                    |
| `danger`    | `--bad` fill, white text, `--shadow-danger`          | The confirm button of a destructive action (usually inside `ask()`)              |
| `ghost`     | No border or fill until hovered                      | Cancel, quiet tertiary actions                                                   |

```tsx
<Button variant="primary" onClick={() => setOpen(true)}>{t('projects.new')}</Button>
<Button loading={saving} onClick={save}>{t('common.save')}</Button>
<Link to="/migrate" className={buttonClass('secondary')}>{t('projects.migrate')}</Link>
```

Use `buttonClass(variant)` to make a `<Link>` or `<a>` look like a button, instead of wrapping a `<Button>` in a link. The danger button's white text is the one deliberate fixed colour among the controls.

### Surfaces: `Card`, `Notice`, `ErrorBox`, `LogBox`

- **`Card`** is the glass card (`glass rounded-card`). It is the container for any group of content; pass the padding as `className`.
- **`Notice tone="info|warn|ok"`** is a tinted box with a glowing dot, for information, warnings and success inside a page or card.
- **`ErrorBox error={…}`** is a tinted error box. It renders nothing when `error` is null, so you can always render it.
- **`LogBox`** is for build, runtime and service logs: monospace, `bg-code-strong`, scrolling, at most 60 vh tall.

```tsx
<Card className="space-y-4 p-5">…</Card>
<Notice tone="warn">{t('services.publicWarning', { port })}</Notice>
<ErrorBox error={error} />
<LogBox ref={logRef}>{log}</LogBox>
```

### Status: `StatusBadge`, `StatusPill`, `Dot`, `statusColor`

- **`StatusBadge status="running"`** maps a resource status to a colour and label. Statuses that are in progress pulse.
- **`StatusPill color pulse`** is the same pill with your own colour and text. Every status pill in the panel is one of these two.
- **`Dot`** is the glowing dot on its own.
- **`statusColor(status)`** gives the colour for custom drawings.

```tsx
<StatusBadge status={project.status} />
<StatusPill color="var(--warn)" pulse>{t('apps.waitingForChecks')}</StatusPill>
```

The colour mapping:

| Colour   | Statuses                                                     |
| -------- | ------------------------------------------------------------ |
| `--ok`   | `running`                                                    |
| `--warn` | `creating`, `starting`, `stopping`, `restoring`, `upgrading` |
| `--bad`  | `deleting`, `error`                                          |
| `--idle` | `stopped`                                                    |

### Forms: `Field`, `SecretInput`, `Toggle`, `Switch`, `OptionCards`, `chipClass`

- **`Field label hint`** is the label, the control and the hint. Use `group` when the content is a set of buttons (chips, option cards) rather than one input.
- Plain `<input>`, `<select>` and `<textarea>` are already styled by the base layer (pill, token colours, focus halo). Don't restyle them.
- **`SecretInput`** is for secrets that are **not** a login password: API keys, tokens, SMTP and webhook secrets, environment values. It is masked with CSS and has an eye button, and password managers are told to ignore it. Never use `type="password"` for these.
- **`Toggle`** is a switch with its own label and hint, for a settings row. **`Switch`** is a bare switch (`role="switch"`) for a row that already names it; pass `label` for screen readers.
- **`OptionCards`** picks one option out of a few, as cards, when each option needs a sentence of explanation. It is a radio group with arrow-key support; use `compact` inside a form row and `columns` for a grid.
- **`chipClass(on)`** is a small choice chip for presets, filters or a server to pick.
- **`ServerPicker`** is the "which server" chips. It renders nothing on a single-server install.

```tsx
<Field label={t('apps.domain')} hint={t('apps.domainHint')}>
  <input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="app.example.com" />
</Field>

<Field label={t('settings.smtp.password')}>
  <SecretInput value={pass} onChange={setPass} />
</Field>

<Toggle checked={weekly} onChange={setWeekly} label={t('backups.weekly')} hint={t('backups.weeklyHint')} />

<OptionCards
  label={t('install.proxy')}
  value={mode}
  onChange={setMode}
  columns={3}
  options={[
    { id: 'caddy', label: 'Caddy', hint: t('install.caddyHint') },
    { id: 'nginx', label: 'nginx', hint: t('install.nginxHint') },
    { id: 'none', label: t('install.none'), hint: t('install.noneHint') },
  ]}
/>

<button type="button" className={chipClass(size === 'small')} onClick={() => setSize('small')}>
  {t('services.size.small')}
</button>
```

### Tabs: `Tabs`, `tabClass`

`Tabs` is a glass pill bar that scrolls sideways on a narrow screen, with faded edges, and scrolls the active tab into view. `tabClass` styles each tab: the active one is inverted (`bg-tab text-tab-ink`).

```tsx
<Tabs>
  <NavLink end to="/domains" className={tabClass}>
    {t('domains.addresses')}
  </NavLink>
  <NavLink to="/domains/dns" className={tabClass}>
    {t('domains.dns')}
  </NavLink>
</Tabs>
```

For tabs that switch state rather than routes, use `className={tabClass({ isActive: mode === 'import' })}` on a `<button>`. For page sections, use `SideNavLayout` instead (below).

### Settings sections: `SettingsSection`, `SettingsStack`

Settings pages are a `SettingsStack` of `SettingsSection`s. Each section puts its title and a short explanation on the left and its controls in a card on the right; on narrow screens the two stack.

- `wide` puts the title above and gives the content the full width (tables, logs, lists of cards).
- `plain` drops the card around the content, for content that brings its own cards.
- `aside` adds a status line or an action under the description.

```tsx
<SettingsStack>
  <SettingsSection title={t('backups.storage')} desc={t('backups.storageDesc')}>
    <Field label={t('backups.bucket')}>
      <input value={bucket} onChange={(e) => setBucket(e.target.value)} />
    </Field>
  </SettingsSection>
  <SettingsSection title={t('backups.history')} wide aside={<Button onClick={run}>{t('backups.runNow')}</Button>}>
    <Table … />
  </SettingsSection>
</SettingsStack>
```

### Side navigation: `SideNavLayout`, `useSideNavSections`

`SideNavLayout` is the section navigation of Settings and of the project, app and service pages:

- **Wide screens (`lg` and up):** a sticky list on the left, grouped under eyebrow labels. The active item gets an accent bar on a hairline rail.
- **Narrow screens:** one row of text tabs that scrolls sideways, with the active tab underlined.
- **Items** are routes (`to`, with `end` for the index route) or in-page anchors (`anchor`). `dot` marks unsaved changes.
- **Sub-sections:** with `autoSections`, every titled `SettingsSection` on the page is listed under the active item and follows the scroll. A page can list its own sections with `useSideNavSections(items)`.

```tsx
<SideNavLayout
  label={t('apps.sections')}
  groups={[
    {
      items: [
        { label: t('apps.overview'), to: base, end: true },
        { label: t('apps.deploys'), to: `${base}/deploys` },
      ],
    },
    { label: t('apps.settings'), items: [{ label: t('apps.env'), to: `${base}/env`, dot: envDirty }] },
  ]}
  autoSections
>
  <Routes>…</Routes>
</SideNavLayout>
```

### Dialogs: `Modal`, `ask()`, `ConfirmHost`

- **`Modal open onClose title`** is the dialog. It renders at the page root (a portal) on a blurred `bg-overlay` scrim and closes on Escape or a click outside. On phones it is a bottom sheet with a scrolling body.
- **`ask({ title, body, confirm, danger })`** returns a `Promise<boolean>`. It is **the** way to confirm an action. The confirm button is `danger` by default; pass `danger: false` for an ordinary action. `ConfirmHost` is mounted once in `App.tsx`.

```tsx
if (
  await ask({
    title: t('projects.delete.title', { name: p.name }),
    body: t('projects.delete.body'),
    confirm: t('common.delete'),
  })
) {
  await api(`/projects/${p.slug}`, { method: 'DELETE' });
}
```

Never use the browser's `confirm()`, `prompt()` or `alert()`. For a question that needs typed input, such as "type the project name", use a `Modal` with a form.

### Save bar: `SaveBar`, `useLeaveWarning`

Forms with several fields hold a draft and show the `SaveBar` while it is dirty: a floating `glass-strong` bar at the bottom.

- **While dirty**, the bar shows an amber dot, "Unsaved changes" and the list of what changed, with Cancel and Save buttons. The bar also warns before the page is left.
- **After a save**, `saved` shows a confirmation for four seconds.
- **Saving:** `formId` submits a `<form>`; `onSave` calls a function instead.
- **`alt`** adds a second way to save, such as "Save only" beside "Save and deploy".

```tsx
<form id="smtp-form" onSubmit={submit}>…</form>
<SaveBar
  dirty={dirty}
  busy={saving}
  error={error}
  saved={savedMsg}
  changed={changedLabels}
  formId="smtp-form"
  onReset={reset}
/>
```

A single switch or a one-off action (start, deploy, revoke) applies immediately, with no save bar.

### Loading, empty and error states: `LoadGate`, `Loading`, `EmptyState`, `ErrorState`

Use one look everywhere for "loading", "nothing here yet" and "could not load".

- **`LoadGate`** is the first-load gate: `Loading` while waiting, `ErrorState` (with a retry) if the first load failed.
- **`Loading`** variants:
  - `page`: a centred ring and label, 260 px tall;
  - `section`: the same, smaller, for a card, tab or dialog body;
  - `cards`: a skeleton in the shape of `TelemetryCard`s;
  - `rows`: skeleton list rows.

  It fades in after 0.2 s, so a fast response never flashes it, and it reserves height so the layout doesn't jump.

- **`EmptyState`** takes an icon (a `StateIconName` or a node), a title, a description, an `action` and a `secondary`. `size="compact"` is for a list that already sits in a card.
- **After a failure:** a page that already has data keeps showing it, with an `ErrorBox` above it.

```tsx
const { data, error, reload } = usePoll(() => api<{ projects: Project[] }>('/projects'), 5000);
if (!data) return <LoadGate error={error} onRetry={reload} variant="cards" />;
return (
  <>
    <ErrorBox error={error} />
    {data.projects.length === 0 && (
      <EmptyState
        icon={<BrandLogo id="supabase" size={20} />}
        title={t('projects.empty.title')}
        description={t('projects.empty.body')}
        action={{ label: t('projects.new'), onClick: () => setOpen(true) }}
      />
    )}
  </>
);
```

**`Spinner`** is the inline spinner for a busy row or a status. Buttons have their own `loading`.

### Data: `usePoll`

`usePoll(fn, ms, deps)` loads data and refreshes it every `ms` milliseconds (`0` loads once). It returns `{ data, error, reload, setData }`. It is the standard way to fetch a page's data, so the panel stays live without a manual refresh.

### Copying: `CopyField`, `CopyButton`, `CodeBlock`

- **`CopyField value secret onReveal`** shows one value (a URL, a key or a connection string) in a monospace pill, with a Copy button. A `secret` without a value shows dots and a Show button that calls `onReveal`.
- **`CopyButton`** (`components/ui/`) is a regular button that says "Copied" for 1.5 s.
- **`CodeBlock code lang title wrap maxHeight actions`** (`CodeBlock.tsx`) is read-only code (commands, config files, snippets), highlighted with the `--syn-*` colours. It has an icon copy button and an optional file-name bar.
  - Its highlighter loads on demand.
  - Use `wrap` for long one-line commands.
  - Its copy button is a separate, icon-style `CopyButton` exported from `CodeBlock.tsx`, used inside code bars.

Choose by content: one value → `CopyField`; code or a command → `CodeBlock`; logs → `LogBox`.

```tsx
<CopyField value={project.url} />
<CopyField value={key} secret onReveal={reveal} />
<CodeBlock
  lang="bash"
  title=".env"
  code={`SUPABASE_URL=${url}\nSUPABASE_ANON_KEY=${anon}`}
/>
```

### Editors: `KeyValueEditor`, `CodeEditor`

- **`KeyValueEditor`** (`KeyValueEditor.tsx`) is **the** editor for name/value lists: app environment variables, Edge Function secrets and any other `KEY=value` list. Rows are a draft the page holds.
  - `kvState(rows, rules)` gives `dirty`, the values and the changes for the `SaveBar`.
  - `ENV_RULES`: saved values are read back and masked until revealed.
  - `SECRET_RULES`: write-only; saved values are never shown again.
  - Pasting `.env` text merges it into the list.
- **`CodeEditor`** (`CodeEditor.tsx`, default export) is the CodeMirror 6 editor for Edge Functions. Load it lazily with `React.lazy`, so the rest of the panel does not carry it. Its colours come from the `--syn-*` tokens.

### Menus: `Menu`

`Menu label items` is the "⋯" icon button with a small menu, for actions on a row or a card.

- The menu renders at the page root, so cards never clip it, and it opens upwards near the bottom of the screen.
- Keyboard: the arrow keys move, Escape closes.
- An item is `{ label, onClick }` or `{ label, href }` (opens in a new tab). Add `danger: true` for destructive items, and pass `null` to skip an item conditionally.

```tsx
<Menu
  label={t('domains.actions', { address })}
  items={[
    { label: t('common.edit'), onClick: edit },
    canPromote ? { label: t('domains.makePrimary'), onClick: promote } : null,
    { label: t('common.remove'), onClick: remove, danger: true },
  ]}
/>
```

### Resource cards and actions: `TelemetryCard`, `KindIcon`, `RunActions`

- **`TelemetryCard`** is the entity card on the list pages of projects, apps and services. It has:
  - a soft colour glow, from `brandGlow(logoId, KIND_COLOR.kind)`;
  - an icon tile;
  - the status in the corner;
  - a title and subtitle;
  - one big `num` metric with an eyebrow label;
  - optional meta on the right.
- **`KindIcon kind="supabase|app|service"`** is the fallback icon when there is no brand logo.
- **`RunActions`** puts start, restart and stop at the right of a resource's page header. It shows only the actions that make sense now, and stopping asks first.

```tsx
<TelemetryCard
  color={brandGlow(app.framework, KIND_COLOR.app)}
  icon={hasBrand(app.framework) ? <BrandLogo id={app.framework} size={18} /> : <KindIcon kind="app" />}
  title={app.name}
  subtitle={app.domain ?? '—'}
  status={<StatusBadge status={app.status} />}
  value={splitMem(app.memBytes)[0]}
  unit={splitMem(app.memBytes)[1]}
  label={t('apps.memory')}
/>
```

### Other shared pieces

- **`ThemeSwitch`** (`theme.tsx`) is the system / light / dark segmented control.
- **`CommandPalette`** (`Command.tsx`) is ⌘K / Ctrl+K: jump to any page or resource, or start something new. When you add a page, register it there.
- **`Header`** (`Header.tsx`) is the top bar. On wide screens it shows the logo, the menu as one glass pill row in the middle, search and the account menu. On narrow screens it shows the logo, the current section and a drawer. Navigation items live in `NAV`.
- **`ReadyBadge`** is the "ready-made" badge on one-click web apps.
- **Re-authentication:** sensitive API calls answer `403 {code: 'reauth'}`. `api()` then shows the verification dialog (`ReauthHost`) and retries the call. Don't build your own password prompt.

## Layout patterns

### List page header

The title and a one-line summary go on the left, actions on the right, and the row wraps on narrow screens. The primary action comes last (rightmost).

```tsx
<div className="space-y-6">
  <div className="flex flex-wrap items-end justify-between gap-3">
    <div>
      <h1 className="text-4xl font-light tracking-tight">{t('projects.title')}</h1>
      <p className="text-sm text-muted">{t('projects.summary', { count: projects.length })}</p>
    </div>
    <div className="flex gap-2">
      <Button>{t('projects.restoreFromBackup')}</Button>
      <Button variant="primary" onClick={() => setOpen(true)}>
        {t('projects.new')}
      </Button>
    </div>
  </div>
  {/* filters, then content */}
</div>
```

### Detail page header

A back link goes above the title. The title row holds the name, the `StatusBadge` and the group picker, with `RunActions` pushed right (`ml-auto`). The address sits on a muted line below. Status messages follow as `ErrorBox` or `Notice`, then the `SideNavLayout`.

```tsx
<div>
  <Link to="/supabase" className="text-sm text-muted hover:underline">← {t('projects.title')}</Link>
  <div className="mt-2 flex flex-wrap items-center gap-3">
    <h1 className="text-4xl font-light tracking-tight">{p.name}</h1>
    <StatusBadge status={p.status} />
    <div className="ml-auto">
      <RunActions path={`/projects/${p.slug}/actions`} running={…} stopped={…} noun={t('projects.noun')} onDone={reload} />
    </div>
  </div>
  <div className="text-sm text-muted">{p.domain ?? p.url}</div>
</div>
```

### Settings

A page title goes above a `SideNavLayout` (groups of settings pages). Each page is a `SettingsStack` of two-column `SettingsSection`s, and forms with several fields use the `SaveBar`.

### Lists inside cards

Rows inside a card are separated by hairlines (`divide-y divide-[var(--line)]` or `border-t border-line`). Clickable rows take a faint surface on hover and `rounded-row` corners. Row actions go in a `Menu` at the right.

## Interaction patterns

- **Confirm destructive or disruptive actions with `ask()`.** The title is a question ("Delete my-project?"). The body says what happens and what is kept. The confirm button names the action ("Delete", "Stop"), never "OK".
- **Edit, then save.** Forms with several fields keep a draft, show the `SaveBar`, and warn before leaving with unsaved changes. Side-nav items of dirty sections get the amber `dot`.
- **Show the state, don't block.** Long operations (create, deploy, upgrade, restore) return at once and show progress through a pulsing `StatusBadge`, a `Notice` and polling (`usePoll`). Don't freeze the page with a modal spinner.
- **Errors appear where the action happened:**
  - inline with `ErrorBox` in forms and dialogs;
  - as a small `--bad-text` line under the buttons, as `RunActions` does;
  - with `ErrorState` for a failed first load.
- **Errors are translated.** API errors are shown through their error code's translation, not as raw server text.
- **Loading is quiet.** Use `LoadGate` or `Loading` for a first load and the button's `loading` prop for an action. Never show a full-page spinner for a refresh.
- **Empty states point the way.** Say what's missing and offer the action that fixes it (`EmptyState action`).
- **Feedback for copy:** the button turns into "Copied" for 1.5 s. Don't use toasts.
- **Secrets stay hidden** until the user asks to see them (`SecretInput`, `CopyField secret`). Revealing a key may require re-authentication.

## Icons and brand logos

- **Line icons** are inline SVG on a 24 px grid: `stroke="currentColor"`, round caps and joins, stroke width 1.7 to 2.2. They take their colour from the text.
  - `StateIcon` (`components/ui/`) has the shared set: `inbox`, `backup`, `key`, `user`, `globe`, `clock`, `bolt`, `server`, `search`, `folder`, `link`, `list`, `shield`, `code`, `layers`, `alert`, `bell`.
  - Add new shared icons there, not as one-off copies.
  - There is no icon font and no icon package; don't add one.
- **Brand logos** come from [Simple Icons](https://simpleicons.org/) (CC0) through `brands.tsx`:
  - `BrandLogo id size` renders a logo as HTML; `BrandGlyph` renders it inside an SVG;
  - `brandColor(id)` gives the logo's colour, and `brandGlow(id, fallback)` the glow of a resource card;
  - `hasBrand(id)` tells whether a logo exists.
  - Logos keep their brand colour. Near-black logos (GitHub, Next.js, Umami) are drawn in `--text`, so they stay visible in both themes.
  - To add a brand, import it from `simple-icons` into `BRANDS`.
  - Slack is not in Simple Icons; its logo is drawn in `pages/settings/notifications/ChannelIcon.tsx`.
  - Brand names and logos are trademarks of their owners. Use them only to identify the integration.
- **Hangar's logo** is `Logo` in `components/ui/`: a hangar arch in a lime gradient on a dark rounded tile, the same in both themes. The favicon in `index.html` is the flat version.

## Motion

Motion is short and purposeful. All keyframes are in `index.css`:

| Class / animation                    | Use                                                              |
| ------------------------------------ | ---------------------------------------------------------------- |
| `.rise` (`hangar-rise`, 0.45 s)      | Pages, dialogs, menus and the SaveBar enter: 8 px up and fade in |
| `.drawer-in` (0.28 s)                | The mobile drawer slides in from the right                       |
| `.loading-in` (fade, 0.2 s delay)    | Loading states, so fast responses don't flash them               |
| `.state-in` (fade 0.25 s)            | Empty and error states                                           |
| `.skeleton` (`hangar-shimmer`)       | Skeleton placeholders                                            |
| `.loading-ring` (`hangar-spin`)      | The loading ring                                                 |
| `hangar-pulse`                       | The ring around a pulsing status `Dot`                           |
| `hangar-flow`                        | Dashed connection lines on the maps (`.flow`)                    |
| `transition` + `active:scale-[0.98]` | Buttons; card hover lift is `hover:-translate-y-0.5`             |

`prefers-reduced-motion: reduce` turns off rise, drawer, fades, shimmer, pulse and flow, and slows the loading ring down rather than stopping it. New animations must be added to that block.

## Responsive rules

- **Phone first, tested at 375 px.** Every page must work at 375 px wide with no sideways scrolling of the page itself.
- **Breakpoints** are Tailwind's defaults:
  - `sm` (640 px): dialogs become centred cards, page padding grows;
  - `lg` (1024 px): the header shows the full menu, the side nav moves to the left, settings sections become two columns;
  - `xl` (1280 px): settings sections inside a side nav become two columns.
- **Patterns that already handle small screens:**
  - `Modal` is a bottom sheet with a safe-area-aware body;
  - `Tabs` and the narrow `SideNavLayout` scroll sideways with faded edges;
  - the header becomes a drawer;
  - `SaveBar` spans the width;
  - `CodeBlock` shows only the copy icon beside the code.
- **Rows wrap:** use `flex-wrap` for header rows and button groups; `min-w-0` plus `truncate` or `break-words` for long names, URLs and keys.
- **Wide tables and toolbars** go in an `overflow-x-auto` container so they scroll inside themselves, not the page.
- **Right-to-left:** not supported yet. In new code, prefer logical utilities (`ms-*`, `me-*`, `ps-*`, `pe-*`, `start-*`, `end-*`, `text-start`, `text-end`) over `ml-*`, `mr-*`, `pl-*`, `pr-*`, `left-*`, `right-*`, so RTL stays possible. Existing code still uses physical utilities; convert it when you touch it, if that is safe.

## Accessibility

- **Focus:**
  - inputs show `--focus-border` with a 4 px `--focus-halo`;
  - custom controls use `focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)]`;
  - never remove a focus style without replacing it.
- **Semantics:**
  - `Switch` is `role="switch"` with `aria-checked`;
  - `OptionCards` and `ThemeSwitch` are radio groups with arrow keys;
  - `Menu` is `role="menu"` with arrow keys and Escape, and it returns focus to its button;
  - `Modal` is `role="dialog" aria-modal` and closes on Escape;
  - `Loading` is `role="status"` and `ErrorState` is `role="alert"`.
- **Labels:** every icon-only button has an `aria-label`, decorative SVGs have `aria-hidden`, and `Field` wraps its input in a `<label>`.
- **Colour is never the only signal.** Status pills carry text, and unsaved-change dots have a title.
- **Contrast:** light-theme text tokens are at least 4.5:1 on both `--bg` and white. Keep new text on `--text`, `--muted` or the `*-text` tokens. Never put the lime `--accent` on a light background as text; that is what `--accent-text` is for.
- **Language:** `<html lang>` and `dir` follow the active language. `index.html` starts with `lang="en"`, and `initI18n()` in [`src/i18n/index.ts`](apps/panel/src/i18n/index.ts) sets both at start and on every language change. Don't set them anywhere else.

- **Motion:** respect `prefers-reduced-motion` (see [Motion](#motion)).

## Copy and language

- **Every user-facing string goes through i18n.** English is the canonical language and Turkish ships with it; see [CONTRIBUTING.md](CONTRIBUTING.md#translations) for the files, key naming, placeholders and plurals.
- **No hard-coded text in components.** That includes `aria-label`, `title`, placeholders and the labels passed to `ask()`, `EmptyState` and `SaveBar`.
- **Short and plain.** Write for the person who runs the server: say what happens, in as few words as possible. No marketing tone, no exclamation marks, no "Oops".
- **Sentence case** for titles, buttons, tabs and menu items: "New project", not "New Project".
- **Buttons are verbs** that name the result: "Deploy", "Restore backup", "Stop". Creating something uses a leading "+": "+ New project".
- **Questions for confirmations:** "Stop the project?", then one or two sentences on the consequence ("It becomes unreachable; data is kept.").
- **Errors say what happened and what to do next.** Don't blame the user.
- **Numbers, dates, sizes and durations** are formatted with `Intl` for the active locale. Never concatenate them into translated strings.
- **Don't translate:** product names (Hangar, Supabase, Docker), commands, code, environment variables, API fields, log lines.
- Use `example.com` and documentation IP ranges in placeholders and examples, never real domains or addresses.

## Anti-patterns

The project owner has explicitly rejected these, or they contradict the system above. Don't do them, and fix them when you find them.

1. **A second component for the same job.** Use the existing pieces instead of your own:
   - confirm dialog: `ask()`;
   - copy button: `CopyButton` / `CopyField`;
   - status pill: `StatusPill`;
   - tab bar: `Tabs`;
   - key/value editor: `KeyValueEditor`;
   - empty or loading state: `EmptyState` / `LoadGate`;
   - option picker: `OptionCards` / `chipClass`;
   - save button row: `SaveBar`.
2. **Native browser dialogs** (`window.confirm`, `prompt`, `alert`). Use `ask()` or a `Modal`. (`ask()` falls back to `confirm()` only when no `ConfirmHost` is mounted.) Known leftovers to migrate: token revocation in `pages/settings/Mcp.tsx` and the typed confirmation in `pages/supabase/SchemaDiff.tsx`.
3. **Hard-coded colours:** `bg-white/…`, `text-white`, `text-black`, `#fff`, `#000`, Tailwind palette colours (`text-green-500`, `bg-red-600`) or one-off hex values. Use the tokens. The only deliberate exceptions:
   - brand logos and `KIND_COLOR`;
   - the `Logo` gradient;
   - the avatar's lime gradient with black initials;
   - the danger button's white text;
   - the white backdrop behind the TOTP QR code, which scanners need.
4. **Black or hard borders.** Borders are hairlines (`--line`, `--line-strong` on hover or floating glass), never `border-black`, solid dark greys or thick borders.
5. **Rectangular controls.** A 12 px radius on inputs, buttons or tab bars was tried and rejected: controls are pills (`rounded-control`). Don't use ad-hoc radii (`rounded-lg`, `rounded-xl`, `rounded-[10px]`); use the [radius scale](#corner-radius).
6. **Opaque or flat cards.** Cards are `glass` (or `Card`), and floating surfaces are `glass-strong`. Don't use solid `bg-[#111]` boxes.
7. **Accent overuse.** Lime fills are for the primary action, the active state, healthy status and focus. Don't use them for large backgrounds, headings or several primary buttons side by side.
8. **Heavy page titles.** Page titles are `font-light`; don't make them bold.
9. **`type="password"` for secrets that are not login passwords.** Browsers offer to save them as the panel password. Use `SecretInput`.
10. **Raw server text in the UI.** Don't show an API error message without translating it, and don't use hard-coded English or Turkish strings in components.
11. **Fixed overlays inside glass.** A `position: fixed` element inside a `backdrop-filter` or animated ancestor is positioned against that ancestor. Use `Modal` and `Menu` (portals), or `createPortal`.
12. **Spinners that flash or block.** Don't show a loader for a fast refresh, and don't use a full-page spinner after the first load.
13. **New icon packs, fonts or UI libraries.** Use inline SVG, `StateIcon`, `simple-icons` and Manrope.
14. **Animations that ignore reduced motion**, or decorative motion with no purpose.
15. **Layouts that break at 375 px**, such as fixed widths or non-wrapping button rows.

## Checklist for UI changes

- [ ] Uses existing components from `components/ui/` and the shared modules; nothing duplicated.
- [ ] Colours, radii, shadows and fonts come from the tokens and utilities above.
- [ ] Looks right in **both** themes.
- [ ] Works at **375 px** and on wide screens.
- [ ] Destructive actions go through `ask()`; forms with several fields use `SaveBar`; first loads use `LoadGate`; empty lists use `EmptyState`.
- [ ] All text goes through i18n (English plus Turkish); no hard-coded strings or locale-specific formatting.
- [ ] Keyboard and screen reader: focus visible, labels on icon buttons, correct roles.
- [ ] Reduced motion respected.
- [ ] Screenshots of dark, light and mobile in the pull request.
