// Narrow lazy boundary for Preview1 network helper so dynamic import does not capture the whole waffle/adapter/host barrel.
export { createPreview1Network } from "waffle/adapter/host";
