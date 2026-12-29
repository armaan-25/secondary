// `secondary browse`: a viewer for v1 shared spaces, built as a functional core and an imperative
// shell. data.ts is the boundary with the space server, model.ts holds the state and `reduce`,
// theme.ts, preview.ts and view.ts draw, and run.ts owns the terminal and carries out effects.
export { browse } from "./run";
