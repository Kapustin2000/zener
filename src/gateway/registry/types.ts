// Types for the Product registry modules: the domain product registry
// (product-registry.ts) and the product-id read/require helpers
// (product.ts). See those files for the logic.
//
// Shim inventory: product-registry.ts re-exports its registry-operation types;
// product.ts re-exports its product-id result type; registry-bootstrap.ts
// re-exports its bootstrap result types.

import type { PRODUCT_ID_DUPLICATE, PRODUCT_ID_INVALID, PRODUCT_NOT_FOUND, STATE_ROOT_COLLISION, STATE_ROOT_REQUIRED, STATUS_INVALID } from './product-registry.ts';
import type { PRODUCT_UNKNOWN } from './product.ts';

// --- product-registry.ts ------------------------------------------------------------

export type ProductStatus = 'active' | 'paused' | 'disabled';
export type ProductPolicy = Readonly<Record<string, unknown>>;
export type ProductRefusalCode =
  | typeof PRODUCT_NOT_FOUND
  | typeof PRODUCT_ID_DUPLICATE
  | typeof PRODUCT_ID_INVALID
  | typeof STATE_ROOT_REQUIRED
  | typeof STATE_ROOT_COLLISION
  | typeof STATUS_INVALID;

export interface Product {
  readonly id: string;
  readonly repositoryPath: string;
  readonly remote: string;
  readonly stateRoot: string;
  readonly status: ProductStatus;
  readonly policy: ProductPolicy;
}

/** Explicit persistence handed to every operation; no hidden registry state. */
export interface ProductRegistry {
  readonly products: Readonly<Record<string, Product>>;
}

export interface ProductRefusal {
  readonly ok: false;
  readonly code: ProductRefusalCode;
  readonly reason: string;
  readonly value?: never;
}

export interface ProductRegistration {
  readonly id: string;
  readonly repositoryPath: string;
  readonly remote: string;
  readonly stateRoot: string | undefined;
  readonly status?: ProductStatus;
  readonly policy: ProductPolicy;
}

export interface ProductSuccess<T> {
  readonly ok: true;
  readonly value: T;
  readonly code?: never;
  readonly reason?: never;
}

export type ProductResult<T> = ProductSuccess<T> | ProductRefusal;
export type RegisterResult = ProductResult<{ readonly registry: ProductRegistry; readonly product: Product }>;
export type UpdateStatusResult = ProductResult<{ readonly registry: ProductRegistry; readonly product: Product }>;

// --- product.ts ----------------------------------------------------------------------

export type ProductId = string;
export type ResolvedProductId = ProductId | typeof PRODUCT_UNKNOWN;
export type RequireProductIdResult =
  | { readonly ok: true; readonly productId: ProductId }
  | { readonly ok: false; readonly reason: string };

// --- registry-bootstrap.ts ------------------------------------------------------------

export interface RegistryBootstrapSuccess {
  readonly ok: true;
  readonly value: ProductRegistry;
  readonly code?: never;
  readonly reason?: never;
}

export interface RegistryPostgresRefusal {
  readonly ok: false;
  readonly code: 'REGISTRY_POSTGRES_UNAVAILABLE' | 'REGISTRY_POSTGRES_MALFORMED';
  readonly reason: string;
  readonly value?: never;
}

export type RegistryBootstrapResult = RegistryBootstrapSuccess | RegistryPostgresRefusal;
