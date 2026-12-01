import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ListFilter } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useSessionStore } from '@/stores/sessionStore';
import { useUIStore } from '@/stores/uiStore';
import {
  SPECIAL_FILTERS,
  collectAdapterOptions,
  type SpecialFilterGroupId,
  type SpecialFilterId,
  type SpecialFilterOption,
} from '@/utils/sessionFilters';
import { WorkerDot } from '@/components/worker/WorkerDot';

/** Menu width (Tailwind w-64). Also the clamp basis for narrow viewports. */
const MENU_WIDTH = 256;
const VIEWPORT_MARGIN = 8;
const MIN_MENU_HEIGHT = 160;

type FilterGroupId = 'adapter' | SpecialFilterGroupId;

/** Second-level groups of the pre-existing special filters, in display order. */
const SPECIAL_FILTER_GROUPS: { id: SpecialFilterGroupId; title: string }[] = [
  { id: 'identity', title: 'Identity' },
  { id: 'state', title: 'State' },
  { id: 'queue', title: 'Queuing & unread' },
];

/** Options per group; labels/descriptions stay owned by SPECIAL_FILTERS. */
const SPECIAL_FILTER_OPTIONS: Record<SpecialFilterGroupId, SpecialFilterOption[]> = {
  identity: SPECIAL_FILTERS.filter((option) => option.group === 'identity'),
  state: SPECIAL_FILTERS.filter((option) => option.group === 'state'),
  queue: SPECIAL_FILTERS.filter((option) => option.group === 'queue'),
};

/**
 * Dot spec per State option, handed to the SAME WorkerDot the Session card
 * renders, so size, shape and colour cannot drift from the card:
 * running=accent, idle=success, held=warning, offline=tertiary,
 * illegal=danger (the card's illegalOffline projection).
 */
const STATE_DOT_PROPS: Partial<
  Record<SpecialFilterId, { status?: string; illegalOffline?: boolean }>
> = {
  running: { status: 'running' },
  idle: { status: 'idle' },
  held: { status: 'held' },
  offline: { status: 'offline' },
  illegal: { illegalOffline: true },
};

interface MenuPosition {
  left: number;
  top: number;
  maxHeight: number;
}

/**
 * Session filter menu: a viewport-constrained, internally scrollable popover
 * with four collapsible second-level groups.
 *
 * - Adapter: one checkbox per adapter name present on the live session list
 *   (derived from real data — never a hardcoded registry). Selections inside
 *   the group are OR-ed.
 * - Identity / State / Queuing & unread: the pre-existing special filters,
 *   regrouped for display only, with their AND semantics and persisted ids
 *   kept exactly as before. State renders the five worker states with the
 *   same WorkerDot the Session card uses, right next to each label.
 * - Across groups: AND (handled by utils/sessionFilters).
 *
 * Interaction guarantees:
 * - Expanding/collapsing a group never clears its checkmarks (selection lives
 *   in the UI store, expansion in local state).
 * - Checking an item never closes the menu.
 * - Escape and outside clicks close it; the trigger and every item stay
 *   keyboard reachable (native buttons/checkboxes, aria-expanded, checkbox
 *   roles).
 * - The panel is clamped to the viewport (fixed positioning + measured
 *   trigger rect), so narrow screens never overflow and a long menu scrolls
 *   internally with its last item reachable.
 */
export function SessionFilterMenu() {
  const sessions = useSessionStore((s) => s.sessions);
  const {
    specialFilters,
    adapterFilters,
    toggleSpecialFilter,
    toggleAdapterFilter,
    clearAllFilters,
  } = useUIStore(useShallow((s) => ({
    specialFilters: s.specialFilters,
    adapterFilters: s.adapterFilters,
    toggleSpecialFilter: s.toggleSpecialFilter,
    toggleAdapterFilter: s.toggleAdapterFilter,
    clearAllFilters: s.clearAllFilters,
  })));

  const [open, setOpen] = useState(false);
  // Adapter starts collapsed (dynamic option list); the pre-existing filters
  // stay one click away, exactly like the historical flat State list.
  const [expandedGroups, setExpandedGroups] = useState<Record<FilterGroupId, boolean>>({
    adapter: false,
    identity: true,
    state: true,
    queue: true,
  });
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const adapterOptions = useMemo(() => collectAdapterOptions(sessions), [sessions]);
  const activeCount = specialFilters.size + adapterFilters.size;

  const toggleGroup = useCallback((group: FilterGroupId) => {
    setExpandedGroups((prev) => ({ ...prev, [group]: !prev[group] }));
  }, []);

  const closeMenu = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  // ── Viewport-constrained placement ──
  // Fixed positioning relative to the measured trigger rect, clamped into the
  // viewport: narrow screens cannot overflow horizontally, and the max height
  // always leaves the panel (and its last item) inside the window.
  //
  // The panel's RIGHT edge is anchored to the trigger's right edge, so it opens
  // toward the session list — away from the WorkspaceRail navigation column on
  // the right. Anchoring the left edge (the historical behavior) pushed the
  // w-64 panel over the rail and made its tabs unclickable while the filter
  // was open.
  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.right - MENU_WIDTH), maxLeft);
    const top = rect.bottom + 4;
    const maxHeight = Math.max(MIN_MENU_HEIGHT, window.innerHeight - top - VIEWPORT_MARGIN);
    setPosition({ left, top, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    reposition();
    const onViewportChange = () => reposition();
    window.addEventListener('resize', onViewportChange);
    // Capture phase: any scroll (the page, the sidebar list, the drawer) must
    // keep the panel anchored to its trigger.
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, reposition]);

  // Escape closes from anywhere (document level), plus a menu-level handler so
  // the event never leaks to ancestor handlers.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeMenu();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, closeMenu]);

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center gap-1 p-1 rounded transition-colors ${
          activeCount > 0
            ? 'text-accent bg-accent/10'
            : 'text-text-tertiary hover:text-text-primary'
        }`}
        title="Special filters"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="session-filter-trigger"
      >
        <ListFilter size={14} />
        {activeCount > 0 && (
          <span className="text-[10px] leading-none font-medium" data-testid="session-filter-count">
            {activeCount}
          </span>
        )}
      </button>
      {open && position && (
        <>
          {/* Click-away backdrop */}
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
          {/* z-40 keeps the panel above the session list inside the App's
              `relative z-30` shell. The panel is right-anchored to the trigger,
              so it no longer reaches the WorkspaceRail column; the rail stays
              above the click-away backdrop (z-20) and remains operable while
              the filter is open. The panel stays inside its ancestor stacking
              context, so it never covers a body-level z-40/z-50 portal Modal. */}
          <div
            role="menu"
            aria-label="Session filters"
            data-testid="session-filter-menu"
            className="fixed z-40 flex w-64 flex-col overflow-hidden rounded border border-border-default bg-bg-primary shadow-lg"
            style={{ left: position.left, top: position.top, maxHeight: position.maxHeight }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                closeMenu();
              }
            }}
          >
            {/* Only the group list scrolls; the Clear action stays pinned. */}
            <div className="min-h-0 flex-1 overflow-y-auto py-1">
              {/* ── Adapter group (OR within the group) ── */}
              <div role="group" aria-labelledby="session-filter-group-adapter">
                <button
                  type="button"
                  role="menuitem"
                  id="session-filter-group-adapter"
                  aria-expanded={expandedGroups.adapter}
                  aria-controls="session-filter-adapter-items"
                  data-testid="session-filter-group-adapter"
                  onClick={() => toggleGroup('adapter')}
                  className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left hover:bg-bg-hover/40"
                >
                  {expandedGroups.adapter ? (
                    <ChevronDown size={12} className="shrink-0 text-text-tertiary" />
                  ) : (
                    <ChevronRight size={12} className="shrink-0 text-text-tertiary" />
                  )}
                  <span className="text-xs font-medium text-text-primary">Adapter</span>
                  {adapterFilters.size > 0 && (
                    <span className="ml-auto text-[10px] leading-none text-text-tertiary">
                      {adapterFilters.size}
                    </span>
                  )}
                </button>
                {expandedGroups.adapter && (
                  <div id="session-filter-adapter-items">
                    {adapterOptions.length === 0 ? (
                      <p className="px-3 py-1.5 text-[10px] text-text-tertiary">
                        No adapters in the session list
                      </p>
                    ) : (
                      adapterOptions.map((adapter) => (
                        <label
                          key={adapter}
                          role="menuitemcheckbox"
                          aria-checked={adapterFilters.has(adapter)}
                          className="flex items-center gap-2 px-3 py-1.5 cursor-pointer hover:bg-bg-hover/40 select-none"
                        >
                          <input
                            type="checkbox"
                            checked={adapterFilters.has(adapter)}
                            onChange={() => toggleAdapterFilter(adapter)}
                            className="accent-accent shrink-0"
                          />
                          <span className="text-xs text-text-primary">{adapter}</span>
                        </label>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* ── Identity / State / Queuing & unread (existing special
                     filters, regrouped for display only; AND semantics) ── */}
              {SPECIAL_FILTER_GROUPS.map((group) => (
                <SpecialFilterGroup
                  key={group.id}
                  group={group}
                  options={SPECIAL_FILTER_OPTIONS[group.id]}
                  selected={specialFilters}
                  expanded={expandedGroups[group.id]}
                  onToggleGroup={() => toggleGroup(group.id)}
                  onToggleOption={toggleSpecialFilter}
                />
              ))}
            </div>
            {activeCount > 0 && (
              <button
                onClick={clearAllFilters}
                className="w-full shrink-0 text-left px-3 py-1.5 text-xs text-text-tertiary hover:text-text-primary border-t border-border-muted"
              >
                Clear filters
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

interface SpecialFilterGroupProps {
  group: { id: SpecialFilterGroupId; title: string };
  options: SpecialFilterOption[];
  selected: Set<SpecialFilterId>;
  expanded: boolean;
  onToggleGroup: () => void;
  onToggleOption: (id: SpecialFilterId) => void;
}

/**
 * One collapsible group of pre-existing special filters. Selection lives in
 * the UI store, so collapsing never clears a checkmark. State options also
 * render the Session card's WorkerDot next to the label; every other group
 * has no worker-state dot.
 */
function SpecialFilterGroup({
  group,
  options,
  selected,
  expanded,
  onToggleGroup,
  onToggleOption,
}: SpecialFilterGroupProps) {
  const selectedCount = options.reduce(
    (count, option) => count + (selected.has(option.id) ? 1 : 0),
    0,
  );
  return (
    <div
      role="group"
      aria-labelledby={`session-filter-group-${group.id}`}
      className="border-t border-border-muted"
    >
      <button
        type="button"
        role="menuitem"
        id={`session-filter-group-${group.id}`}
        aria-expanded={expanded}
        aria-controls={`session-filter-${group.id}-items`}
        data-testid={`session-filter-group-${group.id}`}
        onClick={onToggleGroup}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left hover:bg-bg-hover/40"
      >
        {expanded ? (
          <ChevronDown size={12} className="shrink-0 text-text-tertiary" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-text-tertiary" />
        )}
        <span className="text-xs font-medium text-text-primary">{group.title}</span>
        {selectedCount > 0 && (
          <span className="ml-auto text-[10px] leading-none text-text-tertiary">
            {selectedCount}
          </span>
        )}
      </button>
      {expanded && (
        <div id={`session-filter-${group.id}-items`}>
          {options.map((option) => {
            const dot = option.group === 'state' ? STATE_DOT_PROPS[option.id] : undefined;
            return (
              <label
                key={option.id}
                role="menuitemcheckbox"
                aria-checked={selected.has(option.id)}
                className="flex items-start gap-2 px-3 py-1.5 cursor-pointer hover:bg-bg-hover/40 select-none"
              >
                <input
                  type="checkbox"
                  checked={selected.has(option.id)}
                  onChange={() => onToggleOption(option.id)}
                  className="mt-0.5 accent-accent shrink-0"
                />
                {dot && (
                  <span
                    data-testid={`session-filter-dot-${option.id}`}
                    className="flex h-4 shrink-0 items-center"
                  >
                    <WorkerDot {...dot} />
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block text-xs text-text-primary">{option.label}</span>
                  <span className="block text-[10px] text-text-tertiary leading-tight">{option.description}</span>
                </span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
