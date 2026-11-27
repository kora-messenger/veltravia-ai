import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

/**
 * The screen failed, and saying so is the whole job.
 *
 * Screens are loaded when they are opened, so a file that does not arrive, or a
 * screen that throws while drawing itself, would otherwise leave the page blank
 * with nothing to press. This catches it, says what happened in plain words and
 * offers the one thing that helps: a reload.
 */

interface Props {
  readonly children: ReactNode;
}

interface State {
  readonly failed: boolean;
}

export class AppErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // The console is where a developer looks; the screen says only what a
    // person needs.
    console.error('Veltravia AI: a screen failed to load', error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="v-chat__thread" role="alert">
        <p className="v-chat__thinking">
          This screen could not load.
          <button type="button" className="v-chat__retry" onClick={() => window.location.reload()}>
            Try again
          </button>
        </p>
      </div>
    );
  }
}
