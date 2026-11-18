declare namespace BunWasm {
  type TlsContextId = number & { readonly __tlsContext: unique symbol };
  type TlsConnectionId = number & { readonly __tlsConnection: unique symbol };

  type TlsFailure = {
    readonly kind: "failure";
    readonly code: string;
    readonly message: string;
    readonly fatal: true;
  };
  type TlsStep =
    | { readonly kind: "progress"; readonly ciphertext: Uint8Array; readonly plaintext: Uint8Array; readonly accepted: number; readonly want?: "read" | "write" }
    | { readonly kind: "wait"; readonly want: "read" | "write"; readonly ciphertext: Uint8Array; readonly plaintext: Uint8Array; readonly accepted: number }
    | { readonly kind: "verify"; readonly ciphertext: Uint8Array; readonly plaintext: Uint8Array; readonly accepted: number; readonly chain: TlsPeerCertificate }
    | { readonly kind: "eof"; readonly ciphertext: Uint8Array; readonly plaintext: Uint8Array; readonly accepted: number }
    | TlsFailure;
  type TlsPeerCertificate = {
    readonly subject?: string;
    readonly issuer?: string;
    readonly subjectAltName?: string;
    readonly validFrom?: string;
    readonly validTo?: string;
    readonly fingerprint?: string;
    readonly fingerprint256?: string;
    readonly fingerprint512?: string;
    readonly serialNumber?: string;
    readonly raw?: Uint8Array;
  };
  type TlsMetadata = {
    readonly authorized: boolean;
    readonly authorizationError?: string;
    readonly protocol: string | null;
    readonly cipher: { readonly name: string; readonly version: string } | null;
    readonly alpnProtocol: string | false;
    readonly peerCertificate?: TlsPeerCertificate;
    readonly peerChain?: readonly TlsPeerCertificate[];
  };
  type TlsNative = {
    tlsCreateContext(options: unknown): number;
    tlsCreateConnection(context: number, options: unknown): number;
    tlsStep(connection: number, event: unknown): TlsStep;
    tlsAcceptIdentity(connection: number, accepted: boolean): TlsStep;
    tlsInspect(connection: number): TlsMetadata;
    tlsRelease(kind: "context" | "connection", id: number): void;
  };
}

declare namespace BunWasm {
  type TlsRawWriteCallback = (error?: unknown) => void;
  type TlsRaw = {
    readonly connected: boolean;
    readonly connecting: boolean;
    readonly pendingPlaintext: boolean;
    readonly pendingFinal: boolean;
    pause(): void;
    resume(): void;
    onData(callback: (bytes: Uint8Array) => void): () => void;
    onEnd(callback: () => void): () => void;
    onError(callback: (error: unknown) => void): () => void;
    onClose(callback: (hadError: boolean) => void): () => void;
    write(bytes: Uint8Array, callback: TlsRawWriteCallback): void;
    shutdown(callback: TlsRawWriteCallback): void;
    destroy(error?: unknown): void;
    ref(): void;
    unref(): void;
  };
  type TlsTransportState =
    | { readonly kind: "Plain"; readonly epoch: number }
    | { readonly kind: "Reserved"; readonly epoch: number; readonly owner: symbol }
    | { readonly kind: "Tls"; readonly epoch: number; readonly owner: symbol }
    | { readonly kind: "Closed"; readonly epoch: number };
}
