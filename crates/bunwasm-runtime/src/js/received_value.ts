// The "Received ..." suffix of Node's ERR_INVALID_ARG_TYPE message
// (lib/internal/errors.js determineSpecificType), shared by assert, util and
// events. Each caller passes how it shows an object without a named
// constructor and keeps any extra number policy itself. Requires nothing, so
// any polyfill can load it without a cycle. String methods are the originals
// bootstrap captured, so user code that replaces them cannot change the error.
(function (internal: BunWasm.Internal) {
  "use strict";

  const { slice, indexOf } = internal.stringIntrinsics;

  function describeReceived(value: unknown, inspectObject: (value: object) => string) {
    if (value === null || value === undefined) return String(value);
    if (typeof value === "function") return `function ${value.name}`;
    if (typeof value === "object") {
      if (value.constructor && value.constructor.name) return `an instance of ${value.constructor.name}`;
      return inspectObject(value);
    }
    if (typeof value === "string") {
      const shown = value.length > 28 ? `${slice(value, 0, 25)}...` : value;
      return `type string (${indexOf(shown, "'") === -1 ? `'${shown}'` : JSON.stringify(shown)})`;
    }
    if (typeof value === "bigint") return `type bigint (${value}n)`;
    return `type ${typeof value} (${String(value)})`;
  }

  return { describeReceived };
})
