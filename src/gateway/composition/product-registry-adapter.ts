// src/gateway/composition/product-registry-adapter.ts
// S-SDK-PRODUCT-REGISTRY: the production `ProductRegistry` port adapter
// (contract.ts, next to Clock/IdGenerator). Wraps the domain Product
// registry state already loaded by `registry-bootstrap.ts`'s
// `bootstrapRegistry` (Postgres, the sole runtime authority) — it performs
// no loading, no persistence, and no filesystem/network access of its own.
//
// Constructed nowhere in production yet: this file only defines the
// adapter; wiring it into `packages/cli/harness.ts`'s `ctx.productRegistry` is a
// later, separate caller-migration commit.
//
// NAMING: the domain state-shaped type (`{ products: Record<id, Product> }`,
// src/gateway/registry/product-registry.ts) is imported here as
// `ProductRegistryState` — an alias at this import site only, per the
// owner's ruling. The domain module's own export name is unchanged.

import {
  getProduct as domainGetProduct,
  listProducts as domainListProducts,
} from '../registry/product-registry.ts';
import type { Product, ProductRegistry as ProductRegistryState } from '../registry/types.ts';
import type { ProductRegistry } from '../contract.ts';

/**
 * Read-facing adapter over an already-loaded domain registry. The domain
 * object is state, not a service — this class is the seam that keeps the
 * `ProductRegistry` port from leaking that shape (ADR, see
 *).
 */
export class DomainProductRegistryAdapter implements ProductRegistry {
  private readonly state: ProductRegistryState;

  constructor(state: ProductRegistryState) {
    this.state = state;
  }

  getProduct(productId: string): Product | undefined {
    const result = domainGetProduct(this.state, productId);
    return result.ok ? result.value : undefined;
  }

  listProducts(): readonly Product[] {
    return domainListProducts(this.state);
  }
}

export function createProductRegistryAdapter(state: ProductRegistryState): ProductRegistry {
  return new DomainProductRegistryAdapter(state);
}
