import { render } from "@builder.io/qwik";
import App from "./routes/index";
// A render failure surfaces as an unhandled rejection in the console.
void render(document, <App />);
