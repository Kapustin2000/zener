// E12-T4: explicit Product registry. Registration is the only way a Product exists.
// This module owns no persistence and performs no discovery or filesystem access.

import path from 'node:path';
import type { Product, ProductRegistry, ProductRefusal, ProductStatus, ProductPolicy, ProductRefusalCode, ProductRegistration, ProductResult, RegisterResult, UpdateStatusResult } from './types.ts';
export type { ProductPolicy, ProductRegistration, ProductRefusalCode, ProductSuccess, ProductResult, RegisterResult, UpdateStatusResult } from './types.ts';

export const PRODUCT_NOT_FOUND = 'PRODUCT_NOT_FOUND' as const;
export const PRODUCT_ID_DUPLICATE = 'PRODUCT_ID_DUPLICATE' as const;
export const PRODUCT_ID_INVALID = 'PRODUCT_ID_INVALID' as const;
export const STATE_ROOT_REQUIRED = 'STATE_ROOT_REQUIRED' as const;
export const STATE_ROOT_COLLISION = 'STATE_ROOT_COLLISION' as const;
export const STATUS_INVALID = 'STATUS_INVALID' as const;

export function createProductRegistry(products: readonly Product[] = []): ProductRegistry {
  const result: Record<string, Product> = {};
  for (const product of products) result[product.id] = product;
  return { products: result };
}

function refusal(code: ProductRefusalCode, reason: string): ProductRefusal {
  return { ok: false, code, reason };
}

// A slug is deliberately stricter than a generic string: it must be one
// unambiguous path segment and may not be a traversal or whitespace token.


export function getProduct(registry: ProductRegistry, id: string): ProductResult<Product> {
  const product = registry.products[id];
  if (product === undefined) return refusal(PRODUCT_NOT_FOUND, `PRODUCT_NOT_FOUND: Product id '${id}' is not registered`);
  return { ok: true, value: product };
}

export function listProducts(registry: ProductRegistry): readonly Product[] {
  return Object.values(registry.products).sort((a, b) => a.id.localeCompare(b.id));
}
export const get = getProduct;
