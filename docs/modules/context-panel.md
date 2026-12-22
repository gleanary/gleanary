# Module: Context Panel

**Status**: Done (Sessions 1–3: shell, desktop side sheet, place-keeping, mobile bottom sheet, widgets, Generate, header slimming; enrichment Session 6 replaced the per-kind Generate with the one enrich request, markdown summaries, Regenerate and the truncation note)
**Last verified against code**: 2026-12-20 (spec revision 4, enrichment Session 6 on `feat/enrichment-s4-s6`)
**Schema tables**: `articles`, `sources` (reads only — no schema change)
**Unimplemented sections**: none

> **Session 2 decision (slot)**: one portal slot is enough. Switching between the side and bottom presentations remounts the portaled widgets, and that is accepted: crossing 768px already closes the panel (§5.1), so the widgets remount on reopen either way. The only state at risk is an in-flight Generate request, and §5.6 keeps it safe by owning the request in `ArticleProvider`, which is not remounted.

---

## 1. Purpose

A right-hand panel that shows information about the thing the current page is about. The left sidebar is for moving between pages. This panel is for context about the page you're on.

v1 ships on the reader view only (`/reader/[id]`). It shows the article's descriptive metadata, AI summary and AI tags. The shell supports tabs and is built from widgets from day one, so v2 can add more without rewrites: cross-references, the article's own highlights, panels on thesis, draft and chat pages, and inline edit.

**What it fixes**: `aiSummary` and `aiTags` had no UI before the panel. Since enrichment Session 6 they are filled by `POST /api/articles/[id]/enrich` (one call for the summary, the tags and the concept index, docs/modules/article-enrichment.md), triggered when the reader opens an unenriched article, or by Generate, Retry and Regenerate in the panel.

---

## 2. Design decisions

- **One shell, page-specific composition.** A single `<ContextPanel>` is rendered by `AppShell`. Each page registers its own tabs and widgets. The shell owns open/close, layout, the mobile sheet and tab rendering.
- **Data is shaped as tabs; the tab bar appears only when needed.** Content is always `tabs: [{ id, label, sections }]`. When `tabs.length === 1`, the tab bar is hidden and sections render directly under their labels.
- **Two presentations, chosen by viewport width:**
  - **Desktop (≥ `md`, 768px): side sheet.** Slides in from the right and **pushes** the content, exactly like the left sidebar (`fixed` panel + content wrapper `margin-right`). It is not modal, so the article stays fully interactive. There is no slide-over mode.
  - **Mobile (< `md`): bottom sheet.** Slides up from the bottom and is **modal**: a backdrop blocks the rest of the app until it closes. It closes on a downward swipe, the X button, a backdrop tap, or Escape.
- **Presentation is chosen by viewport width, not pointer type.** `matchMedia('(min-width: 768px)')` matches the left sidebar's `md:` backdrop breakpoint. A landscape iPad gets the side sheet. `isMobileDevice` (coarse pointer) is _not_ used for this choice.
- **Only one side panel is open at a time.** On desktop, opening the context panel closes the left sidebar, and opening the left sidebar closes the context panel. Every way of opening the sidebar does this: the hamburger, `Cmd/Ctrl+\`, the left-edge swipe and the sidebar's own toggle. The reader column always has `viewport − 320px` (or `viewport − 280px`) to work with, never both.
- **The close is real, not a temporary hide.** Opening the right panel calls the sidebar's `close()`, which persists `sidebar-open=false` in localStorage as usual. Closing the right panel does **not** reopen the left one; the user reopens it if they want it. This keeps the rule simple and avoids a "remembered" state that would surprise after navigation.
- **Open state lives in memory and lasts for the session.** It sits in a React context at the `AppShell` level, so it survives client-side navigation between articles and resets to closed on a full reload. No localStorage. This deliberately differs from the left sidebar, which persists `sidebar-open` in localStorage across reloads.
- **Mobile always starts closed.** The session flag applies to the desktop side sheet only. On mobile, navigating to another article never re-opens the modal sheet.
- **The header loses its metadata.** `ArticleHeader` keeps only the H1. The byline (author · site) and the meta row (date · words · reading time) move to the panel. With the panel closed by default, reading is distraction-free and metadata is one click away. This is an accepted trade-off.
- **The trigger goes in the reader toolbar.** It sits immediately to the right of the `…` menu, as the last item of `ReaderToolbar`.
- **Widgets are read-only in v1, with one exception.** The summary and tags sections have a **Generate** action when empty. No `editable` / `onSave` / `onClick` props in v1. They are added with v2's inline edit.
- **Primitives are narrow.** `<Field>` takes single values only. `<TextBlock>` handles multi-line text and `<TagList>` handles tag arrays.
- **Colors follow the app chrome, not the reader.** The panel uses the left sidebar's token family (`bg-sidebar`, `text-sidebar-foreground`, `border-sidebar-border`), not `--reader-bg` / `--reader-text`. These tokens already follow the Appearance setting (`.dark` class via `THEME_BOOTSTRAP_SCRIPT`), so the panel needs no theme logic.

---

## 3. Schema changes

None.

---

## 4. API contract

No routes of its own. The panel's Generate, Retry and Regenerate actions and the on-open trigger call `POST /api/articles/[id]/enrich` (contract in docs/modules/article-enrichment.md §5), through `requestArticleEnrichment(articleId, { force })` in `src/lib/article-api.ts`, which maps the response's `article` object onto the article row (`aiTags` back to its JSON string).

| Action                   | Body                                                                               | Response                                                 |
| ------------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------- |
| On open, Generate, Retry | `{ force: false }`, or `{ force: true }` when the article is already `done` (§5.6) | `{ article: EnrichedArticleView, cached: boolean }`      |
| Regenerate               | `{ force: true }`                                                                  | same; a failure keeps the previous summary (§7, case 17) |

The route returns **422** when the article has no content, **404** for an unknown article, **409** for a `pending_review` newsletter, **502** for an unusable model reply and **503** when the provider fails or no key is configured. The panel shows the error message inline with a Retry button (under the summary when one exists).

### 4.1 Article tags stay out of the highlight tag list

Article AI tags are a separate vocabulary from highlight tags: enrichment reads the 200 most frequent names of other articles' `ai_tags` as its "existing tags" hint (`getArticleTagVocabulary`, `src/lib/db-helpers.ts`), normalizes suggestions to the existing spelling, and writes `articles.ai_tags` only. **No insert into, and no read from, the `tags` table.** Tags an earlier version of `POST /api/ai/tag` inserted into `tags` stay where they are (migration `0023` removed the unlinked ones).

The former `POST /api/ai/summarize` and `POST /api/ai/tag` routes, their validators, response types and prompts were removed in enrichment Session 6.

---

## 5. Component contract

### 5.1 State — `ContextPanelProvider` (`src/components/layout/context-panel-context.tsx`)

Mounted inside `AppShell`, next to `SidebarProvider`.

```ts
interface ContextPanelContextValue {
  /** Desktop session flag. In-memory; resets on full reload. */
  isOpen: boolean;
  open: () => void;
  close: () => void;
  toggle: () => void;
  /** 'side' (≥ md) or 'bottom' (< md); derived from matchMedia, never stored. */
  presentation: 'side' | 'bottom';
  /** Tabs registered by the current page; null = page has no context panel. */
  content: ContextPanelTab[] | null;
  setContent: (tabs: ContextPanelTab[] | null) => void;
}
```

- One `isOpen` flag serves both presentations: crossing `md` closes the panel, so it never carries over. On mobile (`isSheetOpen = isOpen && presentation === 'bottom'`) it resets to `false` when the route changes or the page drops its content (`usePathname`, in the same render-time adjust block as the sidebar and `md` checks); on desktop it survives navigation.
- Callers (trigger, shortcut) never branch on presentation: `open()` closes the sidebar and opens the current presentation (only the side sheet honours `focusPanel`; Radix focuses the modal sheet), `toggle()` and `close()` act on the one flag.
- As implemented, the value also exposes `isSheetOpen`, `hasContent` (`contentTitle !== null`: drives the trigger and the shortcut in both presentations) and `isAvailable` (`hasContent && presentation === 'side'`: drives the aside and the push margin). `isSheetOpenRef` mirrors `isSheetOpen` for `AppShell`'s swipe listener. The sheet's dialog id is `CONTEXT_PANEL_SHEET_ID` (the trigger's `aria-controls` on mobile).
- `presentation` uses `useSyncExternalStore` over `matchMedia`. The server snapshot is `'side'` with `isOpen = false`, so nothing renders on the server and there is no hydration mismatch.
- If the viewport crosses `md` while the panel is open, the panel **closes**. A layout change should never pop up a modal.

### 5.2 Content registration — `useContextPanelContent(tabs)`

Pages call this hook. It registers content on mount and clears it on unmount. When `content` is null, the trigger is hidden and the panel is not rendered.

```ts
interface ContextPanelTab {
  id: string;
  label: string;
  sections: ContextPanelSection[];
}

interface ContextPanelSection {
  id: string;
  label: string;
  content: ReactNode;
}
```

### 5.3 `<ContextPanel>` (`src/components/layout/context-panel.tsx`)

Rendered once by `AppShell`. It renders one of two presentations.

**Side sheet (desktop)**

- `<aside>`: `fixed inset-y-0 right-0 z-40`, width `CONTEXT_PANEL_WIDTH = 320`, `border-l`, chrome tokens. Slides with `translate-x` over `duration-250 ease-out`, the same as the sidebar.
- `AppShell`'s content wrapper adds `marginRight: CONTEXT_PANEL_WIDTH` when open and `presentation === 'side'`. The transition becomes `transition-[margin-left,margin-right]`.
- Header row: tab label (or "Details") and an X close button. The body scrolls on its own (`overflow-y-auto`).
- Not modal: no backdrop, no focus trap. Only activating the trigger from the keyboard moves focus to the panel's close button. The global shortcut leaves focus in place, so article scrolling keys (Space, PageDown) keep working. On any close (X, Escape, shortcut, the sidebar opening, crossing `md`), if focus was inside the panel it returns to the trigger, or to `<main>` if the trigger is gone.

**Bottom sheet (mobile)**

- **Slot**: the context keeps a single `slotEl`, set by whichever presentation is mounted: the side sheet's body on desktop, the bottom sheet's body while it is open on mobile. No element is moved between containers; switching presentation remounts the portaled widgets, which is accepted (see the header note).
- Built on the existing Radix `Dialog` primitive (`radix-ui`, already a dependency). That gives focus trap, Escape, backdrop-click and `aria-modal` for free. **No new dependency** (no `vaul`).
- Sheet: `fixed inset-x-0 bottom-0`, `max-h-[85dvh]`, rounded top corners, a grab handle at the top, an X button in the header, and a scrollable body. Padding includes `env(safe-area-inset-bottom)`.
- **Swipe to dismiss** (`src/hooks/use-sheet-drag.ts`) uses pointer events on the handle and header (`touch-action: none`; presses on the X button are ignored so it still gets its click). On the body, input goes through native listeners (the body's content is portaled in from another React tree, so React's synthetic events never reach the body element, and React's `onTouchMove` is passive): a non-passive `touchmove` listener, plus pointer listeners that take mouse input only (so touch is never handled twice). A gesture that starts with `scrollTop === 0` and moves mostly down (vertical travel greater than horizontal) is `preventDefault`ed and drives the drag; any other gesture is classified as a scroll for its whole duration and left to the browser. A second finger during a drag cancels it. The sheet follows the finger (`translateY`). On release it closes if the drag is > 25% of the sheet height, or if the velocity over the last 100 ms is > 0.5 px/ms and the drag is at least 10 px, so a jittery tap never dismisses (`shouldDismissSheet`); otherwise it springs back (200 ms ease-out, an instant snap under reduced motion).
- z-index: **above everything in the reader** (`z-[80]` for backdrop and sheet). It must sit above the highlight popover (`z-[70]`), the progress bar (`z-50`), the undo toast (`z-50`) and the TTS player (`z-20`).
- While the sheet is open, `AppShell`'s left-edge swipe gesture is ignored, so the sidebar can't open under a modal.

**Tabs**: render a tab bar only when `tabs.length > 1`. Otherwise render sections in order, each under a small uppercase label.

### 5.4 `<ContextPanelTrigger>` (`src/components/layout/context-panel-trigger.tsx`)

- A `TopBarButton` with the lucide `PanelRight` icon, mirroring `PanelLeft` on the left.
- `aria-label="Toggle details panel"`, `aria-expanded`, `aria-controls`. Shows the active state (`bg-secondary text-foreground`) while open.
- Tooltip: "Details (⌘⇧\\)" on Mac, "Details (Ctrl+Shift+\\)" elsewhere.
- On desktop it toggles `isOpen`. On mobile it opens the sheet.
- Hidden when `content === null`.

### 5.5 Widget primitives (`src/components/context-panel/`)

```ts
// Single values — author, site, source, dates, length
interface FieldProps {
  label: string;
  value: ReactNode | null; // null/'' → em-dash
}

// Multi-line text — AI summary (markdown)
interface TextBlockProps {
  value: string | null;
  variant?: 'text' | 'markdown'; // default 'text'
  emptyState?: ReactNode; // rendered when value is null/empty
}

// Tag array — AI tags
interface TagListProps {
  tags: string[];
  emptyState?: ReactNode;
}
```

As built: `<Field>` renders a `dt`/`dd` row (`data-testid="panel-field"`) inside the About section's `<dl>`; `<TextBlock>` has `data-testid="panel-text-block"`.

`<TextBlock variant="text">` renders plain text through React (auto-escaped), with `whitespace-pre-line`. `<TextBlock variant="markdown">` (the enrichment summary, which is structured markdown) renders through `renderMarkdown()` → `sanitizeArticleHtml()` (DOMPurify) before `dangerouslySetInnerHTML`, styled with the app's `.chat-content` markdown typography. **Rule**: never inject raw model output as HTML (docs/modules/article-enrichment.md §8). Tags render as React text.

### 5.6 `<GenerateAction>` (`src/components/context-panel/generate-action.tsx`)

The empty state for the summary and tags sections. Both read the article's **one** enrich request (there is no per-section request since enrichment Session 6).

- Idle: a short muted hint (`hint` prop) and a "Generate" `Button` (`variant="outline" size="sm"`, `Sparkles` icon). Generate and Retry call `enrich({ force })` with `force` true only when the article is already `done` (a summary whose tags were all dropped): the route answers `cached` otherwise.
- Pending: "Generating…" with a spinner (`role="status"`, no button). Navigating away during the request leaves the server work running; the result is stored on the article.
- Error: the message inline in `text-destructive` (`role="alert"`) with a Retry button.
- Unavailable: if no Anthropic key is configured (`!getConfig('anthropic_api_key')`, passed from the server page to `ArticleProvider` as `aiAvailable` and read from `useArticleEnrich()`), the hint "Add an Anthropic API key in Settings to generate" linking to `/settings`. No button.
- **The request outlives the widget.** The panel widgets can remount (the presentation switches at 768px, see the header note), so the request is not tied to the widget's lifetime: it is not aborted on unmount, and its state lives above the widgets.
- **Ownership: `ArticleProvider`.** `enrichRequest` (`EnrichRequest`: pending, or error with its message; null when idle) and `enrich({ force })` live in `ArticleProvider` and are exposed through `useArticleEnrich()`, a separate context from `useArticle()` so a pending request re-renders only its consumers (both context values are memoised); the request itself is `requestArticleEnrichment(articleId, { force })` in `src/lib/article-api.ts`. A synchronous ref guard drops a second call while one is pending (Regenerate is disabled then too). Why the provider:
  - It is the one owner whose lifetime matches the request's: it is never remounted while you stay on the article (the portaled widgets are), so a remounted widget still shows the spinner and no second request is sent.
  - It remounts per article: the App Router remounts the `[id]` segment, and the reader page also keys its outermost provider (`ArticleStatusProvider`, which wraps `ArticleProvider`) by `article.id` so the guarantee is explicit. A result that settles after you navigate away reaches an unmounted provider and is dropped, so no `articleId` check is needed, and the next visit starts idle with no stale error.
  - Trade-off: leaving an article while its request runs drops the request's state. Coming back shows Generate again (the server still saves the result, which appears on reload, and the route returns the stored result on a second click).
  - Results apply through the provider's own state (`updateArticle`), so the article (summary, tags, `enrichStatus`, `enrichedAt`, `enrichTruncated`) and the request state change together in one render.
  - The request closure captures only the article id, not the article, so a request left running after navigation does not keep the previous article's content in memory.
  - A failed `fetch` (offline, server restart) and an unexpected response shape both end in the inline error, so the spinner always stops.
- **Auto-trigger on mount** (docs/modules/article-enrichment.md §2.5, lazy path): when the provider mounts with `enrichOnOpen` (the page passes `aiAvailable`, unless `ENRICH_BACKGROUND_DISABLED` is set), `enrichStatus` in `none`, `queued` or `batched`, no summary yet, and `status !== 'pending_review'`, it calls `enrich()` once. A ref guards it, so a re-render or Strict Mode's double effect never sends a second request; `failed` is not retried automatically (the panel shows Retry).

---

## 6. v1 widget catalog (reader page)

`src/components/reader/reader-context-panel.tsx` composes one tab, **Details**:

1. **About**: one `<Field>` row per item:
   - **Author**: `article.author`
   - **Site**: `article.siteName`
   - **Source**: `source.name`, shown only when `article.sourceId` is set. Covers RSS feed and newsletter names.
   - **Published**: `formatDate(article.publishedAt)`
   - **Saved**: `formatDate(article.savedAt)`
   - **Read**: `formatDate(article.readAt)`, shown only when set (stamped on first archive)
   - The panel is a client component, so `formatDate` runs in the browser's timezone. A date-only `publishedAt` (`2024-01-15`) is a calendar date and prints as stored (`timeZone: 'UTC'`); zone-less DB timestamps (`datetime('now')`, e.g. `savedAt`) are read as UTC through `parseDbTimestamp` and printed as the local date.
   - **Length**:
     - Web and newsletter articles: `"{wordCount} words · {readingTime(wordCount)}"`
     - PDFs (`pageCount` set): `readingTime(wordCount, pageCount)` → `"42 pages"`
     - `readingTime()` already exists in `src/lib/text-utils.ts` (238 WPM, `max(1, round(words/238))`). Reuse it. Don't recompute.
2. **Summary**: `<TextBlock variant="markdown" value={article.aiSummary} emptyState={<GenerateAction hint="No summary yet." />} />`, with:
   - a **Regenerate** icon button (`RefreshCw`, `aria-label="Regenerate summary and tags"`) as the section's `action`, shown when `aiAvailable`, disabled while pending; it calls `enrich({ force: true })`;
   - the muted note "Summary covers the first part of this document only." (`data-testid="enrich-truncated-note"`) under the summary when `article.enrichTruncated`;
   - the request's error under the summary when a Regenerate failed (the summary is kept, article-enrichment.md §7 case 17).
3. **Tags**: `<TagList tags={parseAiTags(article.aiTags)} emptyState={<GenerateAction hint="No tags yet." />} />`. No Generate of its own: its empty state mirrors the summary's, from the same request.
   - `parseAiTags(raw: string | null, onInvalid?: () => void): string[]` lives in `src/lib/text-utils.ts`. It does `JSON.parse` in a try/catch, checks for an array of strings (no zod, to keep it out of client bundles), and returns `[]` on malformed input. It does not import the logger: text-utils is also bundled for the client, where pino doesn't belong. Server callers pass `onInvalid` to log a warning.

**Data plumbing**: `ReaderPage` already loads `source`. It passes `sourceName` to the panel and `aiAvailable` to `ArticleProvider`, which exposes it through `useArticleEnrich()` next to the auto-trigger it gates. `ArticleContext` already holds the full article row (including `aiSummary`, `aiTags`, `enrichStatus`, `enrichTruncated`, `savedAt`, `readAt`), so no new query is needed. A section may carry an `action` node, rendered at the right of its label by `ContextPanelTabs`.

**Header change**: `ArticleHeader` renders the H1 only. Remove the `article-byline` and `article-meta` blocks. Update the E2E assertions in `e2e/save-and-read.spec.ts` and `e2e/pdf-import.spec.ts` to open the panel and assert on the panel fields instead.

---

## 7. Layout and keeping your place

### 7.1 Push layout (desktop)

The content wrapper in `AppShell` gets `margin-left` (sidebar) and `margin-right` (panel). The reader column keeps `max-w-[680px] mx-auto`, so it is centered in whatever space remains and narrows below 680px when it has to.

Since only one side panel is open at a time, the content width is `viewport − 320` when the context panel is open:

- 1440px → 1120px
- 1024px → 704px
- 768px → 448px (the narrowest desktop case, still a usable column)

### 7.2 Keeping the current paragraph anchored

Opening or closing the side sheet changes the column width. Text reflows, the page height changes, and without correction the reader loses their place. Correct it this way:

1. **Before** the toggle, capture an anchor for the top of the viewport:
   - HTML articles (`.article-content` present): `computeReadingAnchor(container, window.scrollY)` from `src/lib/reading-anchor.ts`. This is the same helper reading-progress restore already uses.
   - PDFs: `{ page, offset }`, where `page` is the page element under the viewport top and `offset` is the fraction into its height.
2. **During** the 250ms transition, re-apply the anchor on each `ResizeObserver` callback (the same pattern as the restore window in `ArticleReader`).
3. **After** `transitionend`, re-apply once more, then stop observing. Cancel early if the user scrolls, wheels or touches (the same `RESTORE_CANCEL_EVENTS`).

Two related protections:

- **Reading progress must ignore reflow.** Closing the panel widens the column and shortens the page, which can push the scroll _ratio_ up without the user reading anything. `ArticleReader`'s scroll handler must skip progress updates while a panel transition is in flight. Expose `isTransitioning` from the context, or reuse the `isResettingProgress` guard pattern.
- **TTS auto-scroll.** While TTS is playing, it owns the scroll position. Skip the anchor restore.

The mobile bottom sheet overlays the content and never changes layout, so no anchoring is needed there.

### 7.3 PDF and newsletter-original views (item 8, now resolved)

These two views don't render as a fluid 680px text column, so a width change affects them differently:

- **PDF (`PdfViewer`)** measures its container with an **undebounced** `ResizeObserver` and passes `width` to every rendered `<Page>`. During the 250ms push animation the width changes every frame, which re-renders every visible page canvas around 15 times. Fix: **debounce `setContainerWidth` by 150ms** (trailing). The PDF then re-renders once, after the panel settles, and the §7.2 page anchor restores the position. The skeleton heights (`width × 1.414`) follow the new width.
- **Newsletter original view** renders the raw email HTML, which is often a fixed 600px table. If the column narrows below that, the email overflows horizontally. Fix: give the original-view container `overflow-x: auto` (the same treatment `globals.css` already gives tables and `pre`). The email scrolls inside its own box instead of breaking the page.

Both are covered in Session 1. The panel itself is the same in every view.

---

## 8. Keyboard

| Shortcut                          | Action                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------- |
| `Cmd/Ctrl+Shift+\`                | Toggle the context panel (or open the sheet on mobile); focus stays where it was |
| `Escape` (focus inside the panel) | Close the panel; focus returns to the trigger (or `<main>`)                      |

- The shortcut mirrors the left sidebar's `Cmd/Ctrl+\`, with Shift for the other side. Match on **`e.code === 'Backslash'`**, not `e.key`, because Shift turns `e.key` into `|` on QWERTY. No browser binds this combination.
- It is handled in `AppShell`'s existing keydown listener and ignored when `content === null`.
- **Escape conflict**: `ArticleReader` binds Escape to `router.back()`. The panel's Escape handler is a `window` listener in the **capture** phase (so it runs before the `document`-capture handlers in `highlight-layer` and `tts-player`) and calls `preventDefault()`. `ArticleReader`, `highlight-layer` and `tts-player` return early when `e.defaultPrevented`. Without this, closing the panel also navigates away.
- **Escape scope**: the panel's Escape handler closes the desktop panel only when focus is inside it. Escape from the article keeps its current meaning (back). On mobile, Radix Dialog owns Escape: its dismissable layer calls `preventDefault()` before closing, so `ArticleReader` does not navigate back. `tts-player` ignores every key whose target is inside a `[role="dialog"]`; otherwise its `document`-capture listener would stop playback and `preventDefault()` first, and Radix would skip the dismiss.
- **AZERTY note**: on French layouts `\` sits on AltGr/Option combinations, so both the existing left shortcut and this one are awkward there. Out of scope for v1 (it affects both panels). Tracked in §11.

---

## 9. Edge cases

- **Null metadata**: `<Field>` renders the label with an em-dash. "Read" and "Source" are skipped rather than dashed when they don't apply.
- **Malformed `aiTags`**: `parseAiTags` returns `[]`. The Tags section shows its Generate empty state.
- **Article with no extractable content** (e.g. a scanned PDF before OCR): the enrich route returns 422. Show the message inline with a Retry button.
- **Double-click on Generate or Regenerate**: the pending state replaces the button (Generate) or disables it (Regenerate), and a synchronous ref guard in the provider drops a second call anyway. The route deduplicates concurrent runs for one article too.
- **Newsletter waiting for sender approval** (`pending_review`): the reader can show it, but the provider never auto-triggers and the route would answer 409; the panel shows Generate, whose error is then shown inline.
- **Navigating between articles with the panel open (desktop)**: it stays open, and the new page's `setContent` replaces the tabs. A pending enrich request from the previous article must not write into the new article's context: the previous article's `ArticleProvider` has unmounted, so its result is dropped (§5.6).
- **Viewport crosses `md` while open**: the panel closes (§5.1).
- **Mutual exclusion and reload**: after a reload, the right panel starts closed (in-memory) and the left sidebar comes back from localStorage. If the right panel was open before the reload, the sidebar was persisted closed, so the user sees neither panel. That is expected.
- **Mobile**: the sheet is modal, so the left sidebar can't be opened while it is up. Opening the sheet while the mobile sidebar overlay is open closes the sidebar first.
- **Shortcut spam**: pressing `Cmd/Ctrl+\` then `Cmd/Ctrl+Shift+\` quickly swaps panels. Each transition re-applies the §7.2 anchor, and a newer transition cancels the previous restore.
- **Mobile sheet + highlight edit mode**: opening the sheet exits highlight edit mode (saving, as click-outside already does), so the popover and drag handles don't linger under the backdrop.
- **Mobile sheet + body scroll**: lock background scroll while the sheet is open (Radix `Dialog` does this).
- **Pages without a panel**: the trigger is hidden, the shortcut does nothing, and the content wrapper has no right margin, even if `isOpen` is still true from an earlier reader visit.
- **Reduced motion**: under `prefers-reduced-motion`, the bottom sheet fades instead of sliding, and the swipe-to-dismiss follow is kept. The side sheet and the content wrapper's margin both switch instantly (no transition), so the panel never overlaps the text mid-fade.

---

## 10. Build plan

Three `module-build` sessions, all Sonnet.

### Session 1: Shell, desktop side sheet, place-keeping (Sonnet, high effort)

**Files**

- `src/types/index.ts`: `ContextPanelTab`, `ContextPanelSection`
- `src/components/layout/context-panel-context.tsx`: provider, `useContextPanel`, `useContextPanelContent`
- `src/components/layout/context-panel.tsx`: side-sheet presentation and tab rendering
- `src/components/layout/context-panel-trigger.tsx`
- `src/components/layout/app-shell.tsx`: provider, right margin, `Cmd/Ctrl+Shift+\`, swipe suppression hook point, mutual exclusion (opening either panel closes the other)
- `src/components/layout/sidebar-context.tsx`: expose an `onOpen` hook (or let the shell wrap `open`/`toggle`) so every sidebar entry point closes the context panel
- `src/components/reader/article-reader.tsx`: `defaultPrevented` Escape guard, progress-tracking pause during transitions
- `src/lib/panel-anchor.ts`: capture/restore around transitions (HTML via `reading-anchor.ts`, PDF by page)
- `src/components/reader/pdf-viewer.tsx`: debounce the width update
- Newsletter original view container: `overflow-x: auto`
- Reader toolbar: trigger after the `…` menu, with a placeholder tab

**Acceptance**

- The trigger toggles the panel, and so does the shortcut.
- Content pushes. Opening the context panel closes the left sidebar, and every way of opening the sidebar (hamburger, `Cmd/Ctrl+\`, swipe, its own toggle) closes the context panel.
- The state survives client navigation between two articles and resets on reload.
- The paragraph at the top of the viewport stays put (±1 line) when toggling mid-article, for HTML and PDF.
- Toggling never advances `readingProgress`.
- Escape inside the panel closes it without navigating back.

### Session 2: Mobile bottom sheet (Sonnet, high effort)

**Files**

- `src/components/layout/context-panel.tsx`: bottom-sheet presentation (Radix Dialog)
- `src/hooks/use-sheet-drag.ts`: pointer-driven drag and dismiss thresholds

**Acceptance**

- Below 768px, the trigger opens a modal sheet.
- The X button, a backdrop tap and a downward swipe each close it.
- A swipe inside a scrolled body scrolls instead of dismissing.
- The sheet sits above the highlight popover and the TTS player.
- The left-edge swipe is inert while the sheet is open.
- The sheet is closed after navigating to another article.
- Crossing 768px while open closes the panel.

### Session 3: Widgets, reader composition, Generate, header slimming (Sonnet, medium effort)

**Files**

- `src/components/context-panel/field.tsx`, `text-block.tsx`, `tag-list.tsx`, `generate-action.tsx`
- `src/components/reader/reader-context-panel.tsx`
- `src/lib/text-utils.ts`: `parseAiTags`
- `src/app/reader/[id]/page.tsx`: pass `sourceName` to the panel and `aiAvailable` to the provider
- the tag route, `src/types/index.ts`, `__tests__/integration/ai.test.ts`: the §4.1 route change (write the integration tests first; the route itself was removed by enrichment Session 6)
- `src/components/reader/article-header.tsx`: H1 only

**Tests**

- Unit: `parseAiTags`; null/empty states for each primitive; `GenerateAction` idle / pending / error / unavailable.
- E2E:
  - Open the panel and verify the fields for a web article and for a PDF ("N pages").
  - Generate a summary with the AI mock (MSW) and see it render without a reload.
  - Navigate to another article: the panel is still open.
  - Hard refresh: the panel is closed.
  - Mobile viewport: the sheet opens and swipe-dismisses.
- Update `e2e/save-and-read.spec.ts` and `e2e/pdf-import.spec.ts` for the removed header metadata.

**Docs**

- `CHANGELOG.md`
- `CLAUDE.md` Module Registry: add row 22, Context Panel. Also fix the stale "Sidebar collapses to icon while reading" line: the sidebar is either 280px or hidden.
- `docs/modules/reader-view.md`: the header now carries the H1 only.
- `docs/modules/ai-features.md`: the tag route's response and behavior (§4.1; since removed).

---

## 11. Open questions

1. **Keyboard on AZERTY.** Revisit both panel shortcuts together, for example by adding a layout-independent alternative.

### Resolved in revision 3

- Narrow desktop with both panels open: **only one side panel at a time** (§2, §7.1).
- Article AI tags vs highlight tags: **separate vocabularies**; the route no longer writes `tags` (§4.1).

---

## 12. Out of scope for v1

- The panel on inbox, library, theses, thesis detail, chat, drafts, settings
- Tab bar UI (appears automatically when v2 adds a second tab)
- Inline edit; `editable` / `onSave` / `onClick` props (v2)
- Cross-references (theses linked to this article's highlights), the highlights mini-list, related articles
- Regenerating an existing summary or tags (v1 only fills empty ones)
- Hero image (if introduced, it goes in the article body)
- The global header refactor that would unify the left and right triggers
