/** A slash command. */
export interface Command {
  args?: string;
  about: string;
  run(argument: string): unknown;
}
