// The longest objective a goal takes, for the daemon that refuses a longer one and the page that
// says so before it makes a session for it. No imports: the page loads this file too.
export const OBJECTIVE_MAX = 4000;
export const tooLong = (objective: string): string | undefined =>
  objective.length > OBJECTIVE_MAX ? `the objective is at most ${OBJECTIVE_MAX} characters; put a longer spec in a file and name the file` : undefined;
