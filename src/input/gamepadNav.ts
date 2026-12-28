import { isGamepadActionPressed, type ControlBindings } from './bindings';
import {
  findSpatialCandidate as skyFindSpatialCandidate,
  GamepadUiNavigator as SkyGamepadUiNavigator,
  type NavDir,
  type SpatialZoneConfig,
} from '@mike10010100/skygame-input/nav';

export type { NavDir };

export interface GamepadNavCallbacks {
  /** Return the active UI root container (topmost modal dialog, finish card, proof cam, or menu), or null when racing live. */
  getActiveScope: () => HTMLElement | null;
  getBindings: () => ControlBindings;
  onBack: () => void;
  onPauseToggle: () => void;
  onQuickStart?: () => void;
  onFeedback?: (kind: 'move' | 'confirm' | 'back') => void;
}

const BSC_ZONE_CONFIG: SpatialZoneConfig = {
  horizontalBarClasses: [
    'menu-header',
    'lobby-nav-row',
    'mode-tabs',
    'controls-tabs',
    'cup-tabs',
    'class-pills',
    'lb-scope-tabs',
    'p2p-footer-actions',
    'pause-actions',
    'finish-actions',
    'dialog-header',
  ],
  cardZoneClasses: [
    'lobby-card',
    'ctrl-settings-grid',
    'ctrl-bind-list',
    'ctrl-lab-actions',
    'settings-body',
    'picker-grid',
    'p2p-browser-panel',
    'ghost-section',
    'p2p-room-head',
    'forge-panel',
  ],
  headerClass: 'menu-header',
  headerDownTargetSelector: '.mode-tabs .active',
};

const BSC_TAB_GROUP_SELECTORS = [
  '.controls-tabs button:not(:disabled)',
  '.cup-tabs button:not(:disabled)',
  '.class-pills button:not(:disabled)',
  '.lb-scope-tabs button[data-lb-scope]:not(:disabled)',
  '.mode-tabs button:not(:disabled)',
] as const;

export function findSpatialCandidate(
  current: HTMLElement,
  candidates: readonly HTMLElement[],
  dir: NavDir,
): HTMLElement | null {
  return skyFindSpatialCandidate(current, candidates, dir, BSC_ZONE_CONFIG);
}

/**
 * Blue Sky Circuit controller-only UI navigator powered by `@mike10010100/skygame-input/nav`
 * (card/bar spatial routing, cyan Edit Mode, expanded top-layer `<select>` popups, 190ms stick
 * snap-back suppression, and 28px pointer-jitter filtering).
 */
export class GamepadUiNavigator extends SkyGamepadUiNavigator {
  constructor(callbacks: GamepadNavCallbacks) {
    super({
      ...BSC_ZONE_CONFIG,
      getActiveScope: callbacks.getActiveScope,
      getPromptStyle: () => callbacks.getBindings().buttonPromptStyle,
      isPausePressed: (pad) => {
        const b = callbacks.getBindings();
        return isGamepadActionPressed(pad, b.gamepad.pause, b.gamepadDeadzone);
      },
      onBack: callbacks.onBack,
      onPauseToggle: callbacks.onPauseToggle,
      onFeedback: callbacks.onFeedback,
      tabGroupSelectors: BSC_TAB_GROUP_SELECTORS,
      scrollContainerSelector:
        '.picker-body, .settings-body, .controls-body, .ghost-body, .p2p-body',
      lookupAttributes: [
        'data-focus-id',
        'data-ctrl-tab',
        'data-cup',
        'data-car-class',
        'data-lb-scope',
        'data-mode',
      ],
      isPauseScope: (scope) => scope.id === 'pause-dialog',
      enableSelectPopup: true,
    });
  }
}
