/**
 * Audit actions. Strings, not an enum, because the column is free text and new
 * sections keep adding actions; keeping them in one place stops near-duplicates
 * like `AUCTION_PUBLISH` and `AUCTION_PUBLISHED` creeping in.
 */
export const AuditAction = {
  AUCTION_CREATED: 'AUCTION_CREATED',
  AUCTION_UPDATED: 'AUCTION_UPDATED',
  AUCTION_PUBLISHED: 'AUCTION_PUBLISHED',
  AUCTION_CANCELLED: 'AUCTION_CANCELLED',
  AUCTION_OPENED: 'AUCTION_OPENED',
  AUCTION_CLOSED: 'AUCTION_CLOSED',
  PAYMENT_PAID: 'PAYMENT_PAID',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PAYMENT_EXPIRED: 'PAYMENT_EXPIRED',
  PAYMENT_AMOUNT_MISMATCH: 'PAYMENT_AMOUNT_MISMATCH',
  PAYMENT_REFUND_PENDING: 'PAYMENT_REFUND_PENDING',
  PAYMENT_REFUNDED: 'PAYMENT_REFUNDED',
  AUCTION_RESULTED: 'AUCTION_RESULTED',
  RESULT_CROSS_CHECK_FAILED: 'RESULT_CROSS_CHECK_FAILED',
  RESULT_OVERDUE: 'RESULT_OVERDUE',
  RESULT_FORCED: 'RESULT_FORCED',
} as const;
export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

export const AuditEntity = {
  AUCTION: 'Auction',
  USER: 'User',
  PAYMENT: 'Payment',
  ORDER: 'Order',
} as const;
export type AuditEntity = (typeof AuditEntity)[keyof typeof AuditEntity];
