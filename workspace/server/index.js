import { createWorkspaceApp } from "./app.js";
const port = Number(process.env.PORT ?? 3100);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("Invalid PORT.");
createWorkspaceApp().listen(port, "0.0.0.0", () =>
  console.log(`Workspace listening on port ${port}`),
);
