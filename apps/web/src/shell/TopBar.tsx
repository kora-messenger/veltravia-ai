import type { ReactNode } from 'react';
import { Menu, type MenuItemDef } from '../components/ui';
import { BrandMark } from '../components/brand/BrandMark';
import { useAgentProfile } from '../agent/AgentProfileProvider';
import type { RouteState } from './useHashRoute';

/* The agent's mark: the cog that sits inside the badge, drawn light enough to
   stay legible at 14dp on the brand blue. */
function CogGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3.1" />
      <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M5.6 18.4l1.6-1.6M16.8 7.2l1.6-1.6" />
    </svg>
  );
}

export interface TopBarProps {
  route: RouteState;
  /** Hidden when the navigation already stands open as the page's column. */
  showMenuButton?: boolean;
  onOpenMobileNav(): void;
}

/** Small 18px glyphs for the popup rows, drawn on one 20-unit grid so the
 *  stroke weight matches the bar's own icons. */
const MenuIcon = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 20 20" className="v-menu__glyph" aria-hidden="true">
    <g
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </g>
  </svg>
);

/** A page with ruled lines: the reference's Notes row. */
const NOTES_GLYPH = (
  <MenuIcon>
    <path d="M4.6 2.9h6.6l4.2 4.2v10H4.6Z" />
    <path d="M11.2 2.9v4.2h4.2" />
    <path d="M7 10.6h6M7 13.2h6" />
  </MenuIcon>
);

/** A monitor on its stand: the reference's Computer row. */
const COMPUTER_GLYPH = (
  <MenuIcon>
    <rect x="2.4" y="4.2" width="15.2" height="9.6" rx="1.4" />
    <path d="M10 13.8v2.6M6.8 16.8h6.4" />
  </MenuIcon>
);

export function TopBar({ route, showMenuButton = true, onOpenMobileNav }: TopBarProps) {
  const profile = useAgentProfile();
  // The chat screen carries neither the product mark nor the assistant's name in
  // its header: the conversation is the page, and the name lives in the menu's
  // agent row and the profile sheet, where it can still be changed. Every other
  // page keeps its mark and its own title.
  const isChat = route.id === 'chat';

  // Two rows, exactly as the reference shows them. Neither surface exists in
  // this release, so both read "Soon" and are disabled: a row that looks
  // tappable and does nothing would be worse than one that says it is not
  // ready. Drop `disabled` and add `onSelect` when the panels land.
  const overflowItems: MenuItemDef[] = [
    {
      id: 'notes',
      label: 'Notes',
      icon: NOTES_GLYPH,
      hint: 'Soon',
      disabled: true,
      onSelect: () => {
        /* The notes surface is not built yet. */
      },
    },
    {
      id: 'computer',
      label: 'Computer',
      icon: COMPUTER_GLYPH,
      hint: 'Soon',
      disabled: true,
      onSelect: () => {
        /* The computer surface is not built yet. */
      },
    },
  ];

  return (
    <header className="v-topbar" data-testid="topbar">
      {showMenuButton ? (
        <button
          type="button"
          className="v-topbar__menu-button"
          aria-label="Open navigation"
          onClick={onOpenMobileNav}
        >
          {/* The menu mark: a rounded square with its left third divided off, drawn
              from the supplied artwork (ink inset 9.4% of the box, 7.7% stroke,
              corners at 26.5% and the divider a third in). */}
          <svg viewBox="0 0 24 24" className="v-icon" aria-hidden="true">
            <g fill="none" stroke="currentColor" strokeWidth="1.5">
              <rect x="2.25" y="2.25" width="19.5" height="19.5" rx="5" />
              <path d="M9 2.25v19.5" />
            </g>
          </svg>
        </button>
      ) : null}
      {isChat ? null : (
        <span className="v-topbar__brand">
          <BrandMark size={22} decorative />
        </span>
      )}
      <div className="v-topbar__context">
        {isChat ? (
          /* The chat screen names its agent once, here, rather than repeating a
             header over every conversation. Until the profile resolves the name
             is left out rather than printed as a guess. */
          <span className="v-topbar__agent-identity">
            <span className="v-topbar__agent-badge" aria-hidden="true">
              <CogGlyph />
            </span>
            {profile.loading ? null : (
              <span className="v-topbar__agent-name">{profile.agentName}</span>
            )}
          </span>
        ) : (
          <h1 className="v-heading-2 v-topbar__title">{route.title}</h1>
        )}
      </div>
      <div className="v-topbar__spacer" />
      <div className="v-topbar__actions">
        {/* The reference's crown, and a real control rather than a decorative
            mark: it opens the plan screen. A crown that does nothing would
            claim a subscription the person may not have. */}
        <a
          className="v-topbar__premium"
          href="#/plan"
          aria-label="Plan and subscription"
          title="Plan and subscription"
        >
          <svg viewBox="0 0 20 20" className="v-icon" aria-hidden="true">
            <g
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M4.8 15.2 3.4 6.6 7.2 9.4 10 4.8l2.8 4.6 3.8-2.8-1.4 8.6Z" />
            </g>
          </svg>
        </a>
        <Menu
          triggerLabel="Panel menu"
          items={overflowItems}
          trigger={
            <span className="v-topbar__account-icon">
              {/* The reference glyph: a document with three ruled lines in the
                  upper right, and a monitor standing in front of its lower-left
                  corner. The monitor is drawn over a surface-coloured copy of
                  itself so the document's corner reads as behind it instead of
                  two strokes crossing. */}
              <svg viewBox="0 0 20 20" className="v-icon" aria-hidden="true">
                <g
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="8.25" y="1.6" width="10" height="8.7" rx="1.5" />
                  <path d="M10.9 4.3h4.4M10.9 6.3h4.4M13.4 8.3h1.9" />
                </g>
                <g
                  className="v-topbar__icon-knockout"
                  fill="none"
                  strokeWidth="3.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="1.8" y="7.8" width="11" height="8" rx="1.5" />
                  <path d="M7.3 15.8v1.6M5.1 17.8h4.4" />
                </g>
                <g
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="1.8" y="7.8" width="11" height="8" rx="1.5" />
                  <path d="M7.3 15.8v1.6M5.1 17.8h4.4" />
                </g>
              </svg>
            </span>
          }
        />
      </div>
    </header>
  );
}
