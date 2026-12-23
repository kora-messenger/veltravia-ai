/**
 * The actions this step actually ships.
 *
 * Two, and both are honest about what they are: one reads an application's
 * metadata through the platform's own project engine, the other records a note in
 * the run output. Neither touches the network, the filesystem, a shell or a
 * model, so neither can become a way to run something we did not write.
 *
 * This is deliberately a short list. Agent, integration and scheduling actions
 * belong to Steps 75 to 77, where the infrastructure they need exists; shipping
 * them now would mean shipping a catalogue of things that refuse to run.
 */
import type { WorkflowActionHandler } from './actions.js';
import type { WorkflowProjectPort } from './types.js';

export const PROJECT_READ_ACTION = 'project.read';
export const RUN_NOTE_ACTION = 'run.note';

/** Reads one application's metadata. Read-only, and scoped by the run context. */
export function projectReadAction(projects: WorkflowProjectPort | null): WorkflowActionHandler {
  return {
    descriptor: {
      id: PROJECT_READ_ACTION,
      title: 'Read application',
      description:
        "Returns the application's id, name, status and revision. It cannot change anything.",
      permissions: ['project:read'],
      fields: [],
      chargeable: false,
      available: projects !== null,
      unavailableReason:
        projects === null
          ? 'This deployment has no project store wired to the workflow engine.'
          : null,
    },
    async run(context) {
      if (projects === null) {
        throw new Error('No project store is wired to the workflow engine.');
      }
      const project = await projects.getProject(context.projectId);
      if (project === null || project.ownerRef !== context.ownerRef) {
        // The same answer as a missing application: a run never confirms that
        // someone else's application exists.
        throw new Error('The application is not available to this workflow.');
      }
      return {
        id: project.id,
        name: project.name,
        status: project.status,
        revision: project.revision,
      };
    },
  };
}

/** Records a note in the run output. Useful for proving a definition end to end. */
export function runNoteAction(): WorkflowActionHandler {
  return {
    descriptor: {
      id: RUN_NOTE_ACTION,
      title: 'Record a note',
      description: 'Writes one line into the run output. It changes nothing else.',
      permissions: ['workflow:run'],
      fields: [
        {
          name: 'text',
          type: 'string',
          required: true,
          description: 'The note to record.',
          maxLength: 500,
        },
      ],
      chargeable: false,
      available: true,
      unavailableReason: null,
    },
    async run(context) {
      const text = context.input.text;
      return { note: typeof text === 'string' ? text : '' };
    },
  };
}
