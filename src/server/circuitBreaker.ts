export type CircuitState = 'closed' | 'open' | 'half-open';

interface HostCircuit {
  failures: number;
  openedAt: number | null;
  halfOpenInFlight: boolean;
}

const FAILURE_THRESHOLD = 4;
const OPEN_DURATION_MS = 30_000;

const circuits = new Map<string, HostCircuit>();

function getCircuit(host: string): HostCircuit {
  let circuit = circuits.get(host);
  if (!circuit) {
    circuit = { failures: 0, openedAt: null, halfOpenInFlight: false };
    circuits.set(host, circuit);
  }
  return circuit;
}

export function canAttemptHost(host: string): boolean {
  const circuit = getCircuit(host);
  if (circuit.openedAt === null) {
    return true;
  }

  const elapsed = Date.now() - circuit.openedAt;
  if (elapsed >= OPEN_DURATION_MS) {
    if (!circuit.halfOpenInFlight) {
      circuit.halfOpenInFlight = true;
      return true;
    }
    return false;
  }

  return false;
}

export function recordHostSuccess(host: string): void {
  const circuit = getCircuit(host);
  circuit.failures = 0;
  circuit.openedAt = null;
  circuit.halfOpenInFlight = false;
}

export function recordHostFailure(host: string): void {
  const circuit = getCircuit(host);
  circuit.halfOpenInFlight = false;
  circuit.failures += 1;

  if (circuit.failures >= FAILURE_THRESHOLD) {
    circuit.openedAt = Date.now();
  }
}

export function getCircuitSnapshot(): Record<string, { state: CircuitState; failures: number }> {
  const snapshot: Record<string, { state: CircuitState; failures: number }> = {};
  const now = Date.now();

  for (const [host, circuit] of circuits.entries()) {
    let state: CircuitState = 'closed';
    if (circuit.openedAt !== null) {
      state = now - circuit.openedAt >= OPEN_DURATION_MS ? 'half-open' : 'open';
    }
    snapshot[host] = { state, failures: circuit.failures };
  }

  return snapshot;
}
