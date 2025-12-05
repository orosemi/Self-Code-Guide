# Discord-Roblox Studio Bridge System - Design Guidelines

## Design Approach
**System-Based Approach**: Developer-focused dashboard inspired by Linear, Vercel, and Railway. Prioritizes clarity, efficiency, and real-time data visualization for technical users managing bot operations.

## Core Design Principles
1. **Information Hierarchy First**: Critical status indicators always visible
2. **Real-time Feedback**: Live connection status, command execution states
3. **Developer-Friendly**: Technical aesthetics, monospace for data, clear error states
4. **Minimal Cognitive Load**: Clean layouts, purposeful use of space

---

## Typography

**Font Families**:
- Primary: Inter (via Google Fonts) - UI elements, body text
- Monospace: JetBrains Mono (via Google Fonts) - Code, logs, command output

**Type Scale**:
- Display (H1): text-4xl font-bold - Page titles
- Section (H2): text-2xl font-semibold - Section headers
- Subsection (H3): text-lg font-medium - Card titles, labels
- Body: text-sm - Default text
- Caption: text-xs - Timestamps, metadata
- Code: text-sm font-mono - Command output, logs, JSON data

---

## Layout System

**Spacing Primitives**: Use Tailwind units of **2, 4, 6, and 8**
- Tight spacing: p-2, gap-2 (related items)
- Standard spacing: p-4, gap-4 (default)
- Section spacing: p-6, py-8 (major sections)
- Page margins: p-8 (outer containers)

**Grid Structure**:
- Dashboard: 12-column grid (grid-cols-12)
- Cards: 2-column on desktop (md:grid-cols-2), stack on mobile
- Stats: 3-4 columns (sm:grid-cols-2 lg:grid-cols-4)

**Container Widths**:
- Login page: max-w-md (centered)
- Dashboard: max-w-7xl (full content)
- Modals: max-w-2xl

---

## Component Library

### Authentication Pages
**Login Form**:
- Centered card (max-w-md) on full viewport
- Logo/title at top
- Input fields with labels, validation states
- Primary action button (full width)
- Role selection tabs (Owner/User) if needed

**Layout**: Single column, vertically centered, clean background

### Dashboard Layout
**Structure**:
- Top nav bar (h-16): Logo, user info, logout
- Sidebar (w-64, hidden on mobile): Navigation links, status indicators
- Main content area: Scrollable, p-8
- Mobile: Hamburger menu, collapsible sidebar

### Status Cards
**Connection Status Card**:
- Icon + label (Studio Connected/Disconnected)
- Timestamp of last poll
- Color-coded indicator dot (green/red)
- Compact layout (p-4)

**Statistics Grid**:
- 4-column grid on desktop
- Metric cards: Large number (text-3xl), label below
- Total commands, uptime, pending count, success rate

### Command History
**Table/List View**:
- Monospace font for command text
- Timestamp (text-xs, muted)
- Status badge (success/error)
- Expandable rows for full output
- Alternating row backgrounds for readability

### User Management
**User List Table**:
- Avatar/icon, username, role badge
- Status indicator (online/offline based on session)
- Action buttons (Edit, Remove) - inline or dropdown
- Add user button (prominent, top-right)

**User Form Modal**:
- Overlay backdrop (backdrop-blur)
- Centered modal (max-w-md)
- Form fields: Username, password, role selector
- Action buttons: Save/Cancel

### Real-Time Logs
**Log Stream Component**:
- Fixed height container (h-96, overflow-y-auto)
- Auto-scroll to bottom
- Monospace text
- Color-coded by log level (info, warn, error)
- Timestamps on each line

### Navigation
**Sidebar Links**:
- Icon + label layout
- Active state: subtle background, border accent
- Hover: background change
- Grouped by section (Dashboard, Users, History, Settings)

**Top Nav**:
- Left: Logo/brand name
- Right: User dropdown (avatar, name, logout)

---

## Interaction Patterns

### Status Indicators
- **Dot indicators**: 8px circle, positioned inline or absolute
- **Pulse animation**: For "connecting" states (animate-pulse)
- **Color coding**: Green (active), Red (offline), Yellow (warning)

### Buttons
**Primary Action**: Solid fill, medium size (px-4 py-2), rounded
**Secondary Action**: Outline style, same padding
**Danger Action**: Red variant, used for delete/remove
**Icon Buttons**: Square aspect ratio, centered icon

### Form Inputs
- Border on default state
- Focus: border accent, subtle glow
- Error: red border, error message below
- Disabled: opacity-50

### Loading States
- Spinner icon for async actions
- Skeleton screens for initial load
- "Loading..." text for clarity

### Modals/Overlays
- Backdrop: Semi-transparent, slight blur (backdrop-blur-sm)
- Modal: Drop shadow, rounded corners
- Close: X button top-right, or Cancel action
- Smooth fade-in animation

---

## Data Visualization

**Command History Timeline**:
- Vertical timeline layout
- Command cards with timestamp, status, output preview
- Expandable details

**Health Dashboard**:
- Large stat numbers
- Small trend indicators (up/down arrows if tracking over time)
- Last updated timestamp

**Connection Monitor**:
- Visual indicator (large icon or illustration)
- Connection strength/latency if available
- Clear "Waiting for Studio..." empty state

---

## Empty States & Error Handling

**Empty States**:
- Icon + heading + descriptive text
- Call-to-action button where applicable
- Example: "No commands yet" with icon, "Commands will appear here"

**Error Messages**:
- Alert box (border, background fill)
- Error icon + heading + description
- Retry button if action failed
- Dismissible close button

**Timeout States**:
- Clear messaging: "Studio connection timeout"
- Suggestion text: "Make sure Studio plugin is running"

---

## Accessibility
- All interactive elements keyboard navigable (tab order)
- Focus indicators on all focusable elements
- ARIA labels for icon-only buttons
- Color + text for status (not color alone)
- Form labels always visible
- Error messages programmatically associated with inputs

---

## Images
**No hero images required** - This is a functional dashboard application. Use icons and illustrations sparingly:
- Login page: Optional small logo/icon at top
- Empty states: Simple line illustrations or icons
- Status indicators: Icon-based (checkmark, X, warning triangle)

All visual elements should be lightweight SVG icons from Heroicons or similar.