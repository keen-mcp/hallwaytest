import { createRoot } from "react-dom/client";
import { connectAppBridge, onAppTeardown } from "../../app-bridge";
import TestRunProgress from "./TestRunProgress";

const mount = document.getElementById("test-run-progress-root");
if (mount) {
  const root = createRoot(mount);
  onAppTeardown(() => root.unmount());
  root.render(<TestRunProgress />);
  void connectAppBridge();
}
