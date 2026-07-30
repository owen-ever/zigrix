export type AdapterCapabilityUnsupportedOperation =
  | 'session_fork'
  | 'redirect'
  | 'queued_cancellation';

export type AdapterCapabilityUnsupported = {
  supported: false;
  code: 'capability_unsupported';
};

export type AdapterCapabilities = {
  session: {
    create: true;
    resume: true;
    fork: AdapterCapabilityUnsupported;
  };
  interrupt: {
    supported: true;
    receipt: 'interrupt_receipt_v1';
    queuedCancellation: AdapterCapabilityUnsupported;
  };
  redirect: AdapterCapabilityUnsupported;
  acknowledgements: {
    providerAck: true;
    operatorAssumed: false;
  };
  unsupported: readonly AdapterCapabilityUnsupportedOperation[];
};

export class CapabilityUnsupportedError extends Error {
  readonly code = 'capability_unsupported';

  constructor(readonly operation: AdapterCapabilityUnsupportedOperation) {
    super(`Adapter capability is unsupported: ${operation}`);
    this.name = 'CapabilityUnsupportedError';
  }
}
