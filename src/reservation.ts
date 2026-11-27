export type ReservationStatus =
  | "ACTIVE"
  | "RELEASED"
  | "EXPIRED";

export type Reservation = {
  id: string;
  tenantId: string;
  sku: string;
  quantity: number;
  idempotencyKey: string;
  status: ReservationStatus;
  expiresAt: number;
};

export type ReserveInput = {
  tenantId: string;
  sku: string;
  quantity: number;
  idempotencyKey: string;
  ttlMs: number;
};

export type TestHooks = {
  beforeCommit?: () => Promise<void>;
  afterStockWrite?: () => Promise<void>;
};

const stock = new Map<string, number>();
const reservations = new Map<string, Reservation>();
const requestKeys = new Map<string, string>();
let sequence = 0;

function stockKey(
  tenantId: string,
  sku: string
): string {
  return `${tenantId}:${sku}`;
}

export function reset(): void {
  stock.clear();
  reservations.clear();
  requestKeys.clear();
  sequence = 0;
}

export function seedStock(
  tenantId: string,
  sku: string,
  available: number
): void {
  stock.set(stockKey(tenantId, sku), available);
}

export function getAvailable(
  tenantId: string,
  sku: string
): number {
  return stock.get(stockKey(tenantId, sku)) ?? 0;
}

export async function reserve(
  input: ReserveInput,
  hooks: TestHooks = {}
): Promise<Reservation> {
  const previousId = requestKeys.get(
    input.idempotencyKey
  );

  if (previousId) {
    return reservations.get(previousId)!;
  }

  const key = stockKey(input.tenantId, input.sku);
  const available = stock.get(key) ?? 0;

  if (input.quantity > available) {
    throw new Error("OUT_OF_STOCK");
  }

  await hooks.beforeCommit?.();

  stock.set(key, available - input.quantity);

  await hooks.afterStockWrite?.();

  const reservation: Reservation = {
    id: `res-${++sequence}`,
    ...input,
    status: "ACTIVE",
    expiresAt: Date.now() + input.ttlMs,
  };

  reservations.set(reservation.id, reservation);
  requestKeys.set(
    input.idempotencyKey,
    reservation.id
  );

  return reservation;
}

export function release(
  tenantId: string,
  reservationId: string
): Reservation {
  const reservation = reservations.get(
    reservationId
  );

  if (!reservation) {
    throw new Error("NOT_FOUND");
  }

  const available = getAvailable(
    reservation.tenantId,
    reservation.sku
  );

  stock.set(
    stockKey(reservation.tenantId, reservation.sku),
    available + reservation.quantity
  );

  reservation.status = "RELEASED";

  return reservation;
}

export function expire(
  now: number
): void {
  for (const reservation of reservations.values()) {
    if (
      reservation.status === "ACTIVE" &&
      reservation.expiresAt <= now
    ) {
      release(
        reservation.tenantId,
        reservation.id
      );

      reservation.status = "EXPIRED";
    }
  }
}
