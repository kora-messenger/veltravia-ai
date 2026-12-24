import { Card } from '../components/ui';
import { Button } from '../components/ui/Button';

/**
 * Settings (Step 78).
 *
 * The memory section lives at its own route so it can be a full screen with its own
 * states; this page is the way in, alongside the note that the rest of settings arrives
 * later. The locked single-menu navigation is untouched.
 */
export function SettingsPage() {
  return (
    <div className="v-page">
      <header className="v-page-head">
        <h1>Settings</h1>
        <p className="v-muted">What the assistant keeps, and what it is allowed to keep.</p>
      </header>

      <Card
        title="Memory"
        description="Everything the assistant remembers about you, with its source, its confidence and how long it keeps it."
      >
        <p className="v-muted">
          You can read, search, correct and delete any memory, set how long conversation memory is
          kept, and switch automatic memory off entirely. Deletion removes the memory from what the
          assistant can use.
        </p>
        <Button
          onClick={() => {
            window.location.hash = '#/memory';
          }}
        >
          Open memory
        </Button>
      </Card>

      <Card title="Platform settings" description="Everything else arrives in a later step.">
        <p className="v-muted">
          Account, integrations and appearance settings arrive in a later checkpoint. Your theme
          choice in the account menu already applies.
        </p>
      </Card>
    </div>
  );
}
