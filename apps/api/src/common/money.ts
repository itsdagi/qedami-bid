/**
 * Money helpers re-exported from the shared package so API code has one import path.
 * The implementation lives in `packages/shared/src/money.ts`.
 */
export {
  SANTIM_PER_ETB,
  MoneyParseError,
  parseEtb,
  formatEtb,
  formatEtbWithUnit,
  isSantim,
  assertSantim,
  isOnBidGrid,
} from '@qedami/shared';
