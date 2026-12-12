---

name: TeamHub HR Management Dashboard

colors:

  background: "#F6F8F7"

  surface: "#FFFFFF"

  surface_subtle: "#EFF5F2"

  border: "#E5ECE9"

  primary: "#2BB696"

  primary_dark: "#1A4D43"

  accent_lime: "#E3F2C1"

  accent_mint_soft: "#D6F3EB"

  text_primary: "#1A2421"

  text_secondary: "#5F6E6A"

  text_muted: "#94A39E"

  success: "#22A06B"

  warning: "#D99B26"

  error: "#E05252"

  info: "#3B82F6"

---

# Design System: TeamHub

## 1. Visual Theme & Atmosphere

TeamHub projects a calm, crisp, and organically modern SaaS aesthetic tailored for human resources and people operations. Rather than relying on sterile corporate blues or heavy dark-mode drama, it pairs a cool mist canvas with pure white modular cards, accented by a refreshing botanical palette of vibrant mint teal, deep forest teal, and soft pastel lime. The result feels approachable, trustworthy, and energizing—softening the friction of data-heavy administrative workflows like payroll, leave tracking, and performance reviews.

The interface strikes a deliberate balance between high information density and visual breathing room. Every screen is structured as a tidy bento-style grid of rounded, flat-elevated cards separated by whisper-thin cool gray borders and consistent gutters. Generous internal padding, clean geometric typography, and restrained color-coding ensure that dense tables, calendars, and multi-metric dashboards remain immediately scannable across both wide desktop monitors and single-column mobile viewports.

## 2. Color Palette & Roles

### Primary Foundation

\* \*\*Cool Mist Canvas (`#F6F8F7`)\*\* — Global application background behind modular cards, providing gentle contrast without harsh grayness.

\* \*\*Pure Crisp White (`#FFFFFF`)\*\* — Primary surface for dashboard cards, left navigation sidebar, top header bar, data tables, and modals.

\* \*\*Soft Sage Tint (`#EFF5F2`)\*\* — Inset surface for nested metric blocks, table header rows, subtle hover states, and neutral badge containers.

\* \*\*Hairline Cool Border (`#E5ECE9`)\*\* — Subtle 1px structural dividers outlining cards, calendar grids, input fields, and table rows.

### Accent & Interactive

\* \*\*Vibrant Mint Teal (`#2BB696`)\*\* — Primary brand and action color used for active sidebar navigation pills, primary CTA buttons, key chart bars, active calendar dates, and progress ring fills.

\* \*\*Deep Forest Teal (`#1A4D43`)\*\* — High-contrast secondary anchor used for peak data bars, secondary donut chart segments, dark icon accents, and strong visual emphasis.

\* \*\*Soft Pastel Lime (`#E3F2C1`)\*\* — Signature warm-fresh highlight surface used for featured KPI summary cards, sidebar upgrade promo banners, calendar event blocks, and time-range filter pills.

\* \*\*Pale Mint Wash (`#D6F3EB`)\*\* — Low-intensity tint for area chart gradients, selected date ranges, subtle icon backdrops, and secondary active states.

### Typography & Text Hierarchy

\* \*\*Deep Charcoal Slate (`#1A2421`)\*\* — Primary text for page titles, card headers, bold KPI numerals, employee names, and primary table values.

\* \*\*Muted Slate Gray (`#5F6E6A`)\*\* — Secondary text for inactive navigation items, metadata labels, subtitles, job titles, and body descriptions.

\* \*\*Soft Pewter Gray (`#94A39E`)\*\* — Tertiary text for search placeholders, chart axis labels, timestamps, file sizes, and out-of-month calendar dates.

### Functional States

\* \*\*Fresh Emerald (`#22A06B` on `#E6F7F1`)\*\* — Positive indicators, "Approved" leave/payroll pills, active employment status, and upward trend chips.

\* \*\*Warm Amber Gold (`#D99B26` on `#FEF5E7`)\*\* — "Pending" approval pills, review alerts, and cautionary calendar tags.

\* \*\*Soft Coral Red (`#E05252` on `#FDECEC`)\*\* — "Rejected" or "Declined" status badges, low-performance alerts, and unread notification dots.

\* \*\*Cool Sky Blue (`#3B82F6` on `#EEF4FF`)\*\* — Neutral informational tags, document attachment indicators, and secondary category markers.

## 3. Typography Rules

\*\*Font Family:\*\* A clean, modern geometric-humanist sans-serif such as \*\*Plus Jakarta Sans\*\* or \*\*Inter\*\* across all headings, UI controls, and data tables. Its open apertures and balanced proportions preserve legibility at compact dashboard sizes (11px–13px) while projecting friendliness in larger display metrics. All numeric metrics, currency values, percentages, and table figures use tabular numerals (`tabular-nums`) for clean vertical alignment.

### Hierarchy & Weights

\* \*\*Page Title (H1):\*\* `20px–22px`, Bold (`700`), tight tracking (`-0.02em`), line-height `1.3`. Paired with subtle breadcrumb trails (`12px`, Regular) directly underneath.

\* \*\*KPI Display Numerals:\*\* `24px–28px`, Bold (`700`), tight tracking (`-0.02em`), line-height `1.15`. Used for hero figures like payroll totals (`$500,000`), performance percentages (`88.75%`), and logged hours (`34h 30m`).

\* \*\*Card & Section Headers (H2):\*\* `15px–16px`, SemiBold (`600`), normal tracking (`-0.01em`), line-height `1.35`.

\* \*\*Subheadings & List Titles (H3):\*\* `13px–14px`, SemiBold (`600`), line-height `1.4`. Used for employee names, document titles, and event headings.

\* \*\*Body & Table Cells:\*\* `12px–13px`, Regular (`400`) to Medium (`500`), line-height `1.5`.

\* \*\*Micro-Labels, Badges & Axis Ticks:\*\* `10px–11px`, Medium (`500`) to SemiBold (`600`), subtle positive tracking (`+0.01em`), line-height `1.2`.

### Spacing Principles

\* Tight vertical coupling (`4px–6px`) between KPI labels and their primary numeric values to establish clear visual grouping.

\* Generous breathing room (`16px–20px`) between card header bars (title + filter dropdown) and the data visualization or list content beneath them.

\* Table rows maintain comfortable vertical rhythm (`12px–14px` top/bottom padding) so dense employee directories and payroll ledgers remain effortless to scan.

## 4. Component Stylings

### Buttons

\* \*\*Primary CTA:\*\* Solid Vibrant Mint Teal (`#2BB696`) background with Pure Crisp White (`#FFFFFF`) Medium/SemiBold text, `10px–12px` corner radius, and `10px 16px` padding. Hover darkens smoothly toward `#229A7E` (`150ms ease`).

\* \*\*Secondary / Filter Pill:\*\* Soft Pastel Lime (`#E3F2C1`) or Pure Crisp White (`#FFFFFF`) with a 1px Hairline Cool Border (`#E5ECE9`), Deep Charcoal Slate (`#1A2421`) text, `8px–10px` radius (or full pill for compact time filters like "Last Year" / "This Week"), and trailing chevron icon.

\* \*\*Icon & Ghost Buttons:\*\* Circular (`9999px`) or softly rounded (`10px`) `36px × 36px` containers in Soft Sage Tint (`#EFF5F2`) or Pure White with subtle border; used for top-bar notifications, settings, calendar arrows, and table row actions.

### Cards & Dashboard Widgets

\* \*\*Standard Surface:\*\* Pure Crisp White (`#FFFFFF`), generous `16px` corner radius, crisp `1px solid #E5ECE9` border, and flat-to-micro elevation (relying on `#FFFFFF` over `#F6F8F7` surface contrast rather than heavy drop shadows). Internal padding is `18px–20px`.

\* \*\*Featured Accent Card:\*\* Soft Pastel Lime (`#E3F2C1`) fill with `16px` radius and no heavy border—used sparingly to spotlight the primary hero metric in a KPI row (e.g., Total Leave Requests or Total Applicants) or the sidebar upgrade banner.

\* \*\*Inset Mini-Cards:\*\* Soft Sage Tint (`#EFF5F2`) or `#F8FAF9` containers with `12px` radius nested inside larger white cards (used for Internal Notes, Document rows, and Employee info chips).

### Navigation

\* \*\*Left Vertical Sidebar (Desktop):\*\* Fixed `220px–240px` Pure White rail separated by a subtle right border. Top displays the TeamHub brand mark. Menu items (`Dashboard`, `Inbox`, `Calendar`, `Employees`, `Attendance`, `Performance`, `Payroll`, `Leave Management`, `Recruitment`) feature `18px` outline icons and `13px` Medium labels.

\* \*\*Active Nav State:\*\* Full-width rounded pill (`10px–12px` radius) filled with Vibrant Mint Teal (`#2BB696`), white icon, and white SemiBold label. Inactive items use Muted Slate Gray (`#5F6E6A`) and shift to Soft Sage Tint (`#EFF5F2`) on hover.

\* \*\*Sidebar Promo Footer:\*\* Pinned Soft Pastel Lime (`#E3F2C1`) card (`16px` radius) at the bottom of the rail with a short value proposition and full-width Vibrant Mint Teal button.

\* \*\*Top Utility Bar:\*\* Houses page title/breadcrumbs on the left, a pill-shaped global search bar (`Search anything`) in the center-right, circular notification/settings buttons, and a user profile chip (circular avatar + name + role) on the far right.

### Inputs & Forms

\* \*\*Search Fields:\*\* Full-pill (`9999px`) or `12px` rounded inputs on Pure White or Soft Sage Tint (`#EFF5F2`) with a leading magnifying glass icon in Soft Pewter Gray (`#94A39E`). Focus state transitions border to Vibrant Mint Teal (`#2BB696`) with a subtle `2px` Pale Mint Wash (`#D6F3EB`) ring.

\* \*\*Dropdown Selectors & Filters:\*\* Compact `32px–36px` height, `8px–10px` radius, hairline border, and crisp chevron alignment; frequently paired with card titles to toggle date ranges (`June 2033`, `This Week`, `Last Year`).

### Domain-Specific Components

\* \*\*Circular Leave & Performance Gauges:\*\* Thin-to-medium stroke donut rings (`6px–10px` thickness) with rounded line caps. Unfilled tracks use Soft Sage Tint (`#EFF5F2`); active arcs use Vibrant Mint Teal (`#2BB696`) and Deep Forest Teal (`#1A4D43`), centering bold numeric fractions (`14/20`, `88.75%`) directly inside the ring.

\* \*\*Data Visualizations (Bar & Area Charts):\*\* Vertical bar charts feature rounded top corners (`6px–8px`), alternating Pale Mint Wash (`#D6F3EB`), Vibrant Mint Teal (`#2BB696`), and Deep Forest Teal (`#1A4D43`) to highlight peak days/categories. Area line charts use a smooth `2px` Vibrant Mint Teal stroke over a soft vertical fade of Pale Mint Wash to transparent, with minimal dashed horizontal gridlines.

\* \*\*HR Data Tables & Status Pills:\*\* Full-width white card tables with Soft Sage Tint (`#EFF5F2`) header bands, circular `28px–32px` employee avatars paired with name + role/ID, aligned tabular numbers, and high-legibility full-pill status badges (`Approved`, `Pending`, `Rejected`, `Full-Time`).

\* \*\*Calendar & Schedule Grids:\*\* Both compact sidebar mini-calendars (highlighting active dates with solid Vibrant Mint Teal circles and range days with Soft Pastel Lime squares) and full-screen monthly schedule grids containing color-coded rounded event cards (`8px` radius) in Soft Pastel Lime and Pale Mint Wash.

## 5. Layout Principles

### Grid & Structure

\* \*\*Application Shell:\*\* Persistent left sidebar (`240px`) + fluid main content workspace (`max-width: 1440px` centered on ultra-wide screens) with a fixed-height top utility header (`64px–72px`).

\* \*\*Bento Dashboard Grid:\*\* 12-column responsive CSS Grid with `16px–20px` uniform gutters. Complex views like Employee Details split into balanced asymmetric columns (e.g., 3-column profile card | 6-column analytics & leave rings | 3-column calendar & payroll summary), while list-heavy views like Payroll and Leave Management stack a 4-column KPI row above a 2-column chart row and a full-width data table.

### Whitespace Strategy

\* \*\*Base Unit:\*\* Strict `4px` micro-grid with `8px` primary spacing increments (`12px`, `16px`, `20px`, `24px`).

\* \*\*Container Breathing Room:\*\* `20px–24px` outer workspace padding separating the dashboard grid from viewport edges and the sidebar, paired with `16px–20px` internal card padding so charts and tables never feel cramped.

### Alignment & Visual Balance

\* Left-aligned typography across all headers, tables, and form labels for rapid left-edge scanning; numeric columns and currency breakdowns right-align within summary lists (e.g., Payroll Summary).

\* Visual weight is anchored at the top-left of each screen via the active teal nav pill and featured lime/white KPI cards, tapering cleanly into structured multi-row tables below.

### Responsive Behavior & Touch

\* \*\*Desktop (`≥ 1200px`):\*\* Full expanded sidebar, 3-column asymmetric grids, and 4-column KPI strips.

\* \*\*Tablet (`768px – 1199px`):\*\* Collapsible sidebar drawer, 2-column KPI rows, and 2-column chart layouts; tables gain horizontal scroll wrappers.

\* \*\*Mobile (`< 768px`):\*\* Single-column vertical stack with `12px–16px` page gutters. Sidebar collapses into a compact top app bar with menu/back triggers; circular leave rings and small KPI cards reflow cleanly into 2×2 grids with `44px` minimum touch targets on buttons and interactive rows.

## 6. Design System Notes for Stitch Generation

### Language to Use

Describe the interface as a \*\*"clean, airy, organically modern HR SaaS dashboard"\*\* built with \*\*"pure white rounded bento cards resting on a cool mist off-white canvas."\*\* Emphasize \*\*"crisp hairline borders instead of heavy shadows,"\*\* \*\*"botanical mint teal and deep forest teal data visualizations,"\*\* and \*\*"soft pastel lime highlight cards that add warmth without visual clutter."\*\* Specify \*\*"high-clarity tabular typography, circular employee avatars, pill-shaped status badges, and uncluttered whitespace."\*\*

### Color References

\* \*\*Canvas & Surfaces:\*\* Cool Mist Canvas (`#F6F8F7`), Pure Crisp White (`#FFFFFF`), Soft Sage Tint (`#EFF5F2`), Hairline Cool Border (`#E5ECE9`)

\* \*\*Brand & Accents:\*\* Vibrant Mint Teal (`#2BB696`), Deep Forest Teal (`#1A4D43`), Soft Pastel Lime (`#E3F2C1`), Pale Mint Wash (`#D6F3EB`)

\* \*\*Text:\*\* Deep Charcoal Slate (`#1A2421`), Muted Slate Gray (`#5F6E6A`), Soft Pewter Gray (`#94A39E`)

\* \*\*Status Pills:\*\* Fresh Emerald (`#22A06B` on `#E6F7F1`), Warm Amber Gold (`#D99B26` on `#FEF5E7`), Soft Coral Red (`#E05252` on `#FDECEC`)

### Component Prompts

\* \*\*Employee Details Dashboard:\*\* \*"Create a clean, airy HR Employee Details screen on a Cool Mist Canvas (`#F6F8F7`) with a white left sidebar featuring a Vibrant Mint Teal (`#2BB696`) active pill and a Soft Pastel Lime (`#E3F2C1`) upgrade card at the bottom. Arrange Pure White (`#FFFFFF`) rounded bento cards with hairline borders (`#E5ECE9`): a left profile column with a circular avatar and personal details; a center column with 4 circular donut leave gauges, a smooth mint-teal area chart for Performance Overview, and a rounded-top vertical bar chart alternating pale mint, vibrant mint teal, and deep forest teal (`#1A4D43`); and a right column with a mini monthly calendar and itemized Payroll Summary."\*

\* \*\*Leave Management Overview:\*\* \*"Design an HR Leave Management dashboard using the TeamHub visual language: a top row of 4 rounded KPI cards where the lead card is filled with Soft Pastel Lime (`#E3F2C1`) and the remaining three are Pure White (`#FFFFFF`); a middle row combining a dual-tone mint bar chart, a compact calendar with teal date circles, an Employees on Leave avatar list, and a Leave Types donut chart; and a full-width Leave History table with Soft Sage Tint (`#EFF5F2`) headers, search input, and pill-shaped Approved, Pending, and Rejected badges."\*

\* \*\*Mobile Responsive View:\*\* \*"Adapt the TeamHub HR screen into a crisp single-column mobile layout on a Cool Mist Canvas (`#F6F8F7`), collapsing the sidebar into a compact white top header, stacking rounded white bento cards with 16px radius, and arranging small KPI metrics and circular leave gauges into neat 2×2 grids with generous touch targets."\*

### Incremental Iteration

1. \*\*Lock the shell and surface contrast first:\*\* Establish the `#F6F8F7` canvas, `#FFFFFF` cards with `16px` radius and `1px #E5ECE9` borders, and the white left sidebar with its `#2BB696` active pill before populating charts.

2. \*\*Apply color with restraint:\*\* Limit Soft Pastel Lime (`#E3F2C1`) to one hero KPI card, the sidebar promo card, and select calendar/filter accents so it stays fresh rather than overwhelming.

3. \*\*Unify data visualizations:\*\* Keep all charts strictly within the Mint Teal (`#2BB696`), Deep Forest Teal (`#1A4D43`), and Pale Mint Wash (`#D6F3EB`) ramp—reserve red and amber exclusively for semantic status pills and alerts.