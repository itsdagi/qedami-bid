/**
 * Enum values shared by the API and the web app. They mirror the Prisma enums in
 * `apps/api/prisma/schema.prisma`; keep both in step.
 */

export const Role = { USER: 'USER', SUPPORT: 'SUPPORT', ADMIN: 'ADMIN' } as const;
export type Role = (typeof Role)[keyof typeof Role];

/** Roles that reach `/admin`. Everything under it is staff-only. */
export const STAFF_ROLES: Role[] = [Role.SUPPORT, Role.ADMIN];

export const UserStatus = { ACTIVE: 'ACTIVE', SUSPENDED: 'SUSPENDED', CLOSED: 'CLOSED' } as const;
export type UserStatus = (typeof UserStatus)[keyof typeof UserStatus];

export const Language = { am: 'am', en: 'en' } as const;
export type Language = (typeof Language)[keyof typeof Language];

export const OtpPurpose = {
  REGISTER: 'REGISTER',
  LOGIN: 'LOGIN',
  RESET_PASSWORD: 'RESET_PASSWORD',
  CHANGE_PHONE: 'CHANGE_PHONE',
} as const;
export type OtpPurpose = (typeof OtpPurpose)[keyof typeof OtpPurpose];

export const AuctionStatus = {
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
  RESULTED: 'RESULTED',
  NO_WINNER: 'NO_WINNER',
  CANCELLED: 'CANCELLED',
  COMPLETED: 'COMPLETED',
  UNCLAIMED: 'UNCLAIMED',
} as const;
export type AuctionStatus = (typeof AuctionStatus)[keyof typeof AuctionStatus];

export const FeedbackMode = { BLIND: 'BLIND', OWN_STATUS: 'OWN_STATUS' } as const;
export type FeedbackMode = (typeof FeedbackMode)[keyof typeof FeedbackMode];

export const BidStatus = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  CONFIRMED: 'CONFIRMED',
  EXPIRED: 'EXPIRED',
  LATE: 'LATE',
  REFUNDED: 'REFUNDED',
  DISQUALIFIED: 'DISQUALIFIED',
} as const;
export type BidStatus = (typeof BidStatus)[keyof typeof BidStatus];

/** Live feedback shown to a bidder before results (B8). */
export const BidFeedback = {
  LOWEST_UNIQUE: 'LOWEST_UNIQUE',
  UNIQUE: 'UNIQUE',
  NOT_UNIQUE: 'NOT_UNIQUE',
} as const;
export type BidFeedback = (typeof BidFeedback)[keyof typeof BidFeedback];

/** Final outcome shown on a bid after results (B7). */
export const BidOutcome = {
  WON: 'WON',
  UNIQUE_NOT_LOWEST: 'UNIQUE_NOT_LOWEST',
  NOT_UNIQUE: 'NOT_UNIQUE',
  LATE: 'LATE',
  EXPIRED: 'EXPIRED',
} as const;
export type BidOutcome = (typeof BidOutcome)[keyof typeof BidOutcome];

export const PaymentPurpose = { ENTRY_FEE: 'ENTRY_FEE', WINNER_ORDER: 'WINNER_ORDER' } as const;
export type PaymentPurpose = (typeof PaymentPurpose)[keyof typeof PaymentPurpose];

export const PaymentStatus = {
  CREATED: 'CREATED',
  PENDING: 'PENDING',
  PAID: 'PAID',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

export const Provider = {
  MOCK: 'MOCK',
  CHAPA: 'CHAPA',
  TELEBIRR: 'TELEBIRR',
  CBE_BIRR: 'CBE_BIRR',
} as const;
export type Provider = (typeof Provider)[keyof typeof Provider];

/** Payment methods Chapa's direct charge API accepts. */
export const PaymentMethod = {
  telebirr: 'telebirr',
  cbebirr: 'cbebirr',
  mpesa: 'mpesa',
  ebirr: 'ebirr',
} as const;
export type PaymentMethod = (typeof PaymentMethod)[keyof typeof PaymentMethod];

export const OrderStatus = {
  AWAITING_PAYMENT: 'AWAITING_PAYMENT',
  PAID: 'PAID',
  PREPARING: 'PREPARING',
  SHIPPED: 'SHIPPED',
  DELIVERED: 'DELIVERED',
  FORFEITED: 'FORFEITED',
} as const;
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

/** No daily cap: the shortest period a user can limit themselves over is a week. */
export const LimitPeriod = { WEEKLY: 'WEEKLY', MONTHLY: 'MONTHLY' } as const;
export type LimitPeriod = (typeof LimitPeriod)[keyof typeof LimitPeriod];

/** Where a notification is delivered. Stored as text on `Notification.channel`. */
export const NotificationChannel = { SMS: 'SMS', IN_APP: 'IN_APP' } as const;
export type NotificationChannel =
  (typeof NotificationChannel)[keyof typeof NotificationChannel];

/**
 * `Notification.status`. An in-app row is `SENT` the moment it is written — being
 * there is the delivery; an SMS row waits `QUEUED` until the gateway takes it.
 */
export const NotificationStatus = {
  QUEUED: 'QUEUED',
  SENT: 'SENT',
  FAILED: 'FAILED',
} as const;
export type NotificationStatus =
  (typeof NotificationStatus)[keyof typeof NotificationStatus];

export const ExclusionType = { BREAK: 'BREAK', SELF_EXCLUSION: 'SELF_EXCLUSION' } as const;
export type ExclusionType = (typeof ExclusionType)[keyof typeof ExclusionType];

/** Fraud signals computed by B13. Stored as `FraudFlag.signal`. */
export const FraudSignal = {
  SHARED_PAYER: 'SHARED_PAYER',
  SHARED_DEVICE: 'SHARED_DEVICE',
  SHARED_IP_BURST: 'SHARED_IP_BURST',
  COORDINATED_COVERAGE: 'COORDINATED_COVERAGE',
  VELOCITY: 'VELOCITY',
  PAYMENT_MISMATCH: 'PAYMENT_MISMATCH',
} as const;
export type FraudSignal = (typeof FraudSignal)[keyof typeof FraudSignal];

export const FraudSeverity = { LOW: 'LOW', MEDIUM: 'MEDIUM', HIGH: 'HIGH' } as const;
export type FraudSeverity = (typeof FraudSeverity)[keyof typeof FraudSeverity];

/** What a reviewer decided. `null` on `FraudFlag.outcome` means nobody has looked yet. */
export const FraudOutcome = { CLEARED: 'CLEARED', CONFIRMED: 'CONFIRMED' } as const;
export type FraudOutcome = (typeof FraudOutcome)[keyof typeof FraudOutcome];

/** Which signal carries which severity. The table is the specification's, not a choice. */
export const FRAUD_SIGNAL_SEVERITY: Record<FraudSignal, FraudSeverity> = {
  SHARED_PAYER: FraudSeverity.HIGH,
  SHARED_DEVICE: FraudSeverity.MEDIUM,
  SHARED_IP_BURST: FraudSeverity.LOW,
  COORDINATED_COVERAGE: FraudSeverity.HIGH,
  VELOCITY: FraudSeverity.MEDIUM,
  PAYMENT_MISMATCH: FraudSeverity.HIGH,
};

export const JobStatus = {
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  DONE: 'DONE',
  FAILED: 'FAILED',
} as const;
export type JobStatus = (typeof JobStatus)[keyof typeof JobStatus];

/** Auction statuses shown in the public "ended" tab. */
export const ENDED_AUCTION_STATUSES: AuctionStatus[] = [
  AuctionStatus.CLOSED,
  AuctionStatus.RESULTED,
  AuctionStatus.NO_WINNER,
  AuctionStatus.COMPLETED,
  AuctionStatus.UNCLAIMED,
];

/** Bid statuses that hold an amount for a user (enforced by the partial unique index). */
export const LIVE_BID_STATUSES: BidStatus[] = [BidStatus.PENDING_PAYMENT, BidStatus.CONFIRMED];

/** Auctions a bidder is still waiting on: taking bids, or closed and awaiting results. */
export const ACTIVE_BID_AUCTION_STATUSES: AuctionStatus[] = [
  AuctionStatus.OPEN,
  AuctionStatus.CLOSED,
];

/** Auctions whose outcome a bidder already knows. */
export const PAST_BID_AUCTION_STATUSES: AuctionStatus[] = [
  AuctionStatus.RESULTED,
  AuctionStatus.NO_WINNER,
  AuctionStatus.COMPLETED,
  AuctionStatus.UNCLAIMED,
  AuctionStatus.CANCELLED,
];

/** Orders still being settled or fulfilled: the user cannot close their account yet. */
export const OPEN_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.AWAITING_PAYMENT,
  OrderStatus.PAID,
  OrderStatus.PREPARING,
  OrderStatus.SHIPPED,
];

/** Payment statuses that no longer change on their own. */
export const FINAL_PAYMENT_STATUSES: PaymentStatus[] = [
  PaymentStatus.PAID,
  PaymentStatus.FAILED,
  PaymentStatus.EXPIRED,
  PaymentStatus.REFUNDED,
];

/**
 * Statuses `applyVerifiedStatus` has already dealt with, so a repeated webhook or a
 * reconciliation pass changes nothing. `REFUND_PENDING` belongs here even though it is
 * not final: the money arrived and is already on its way back.
 */
export const SETTLED_PAYMENT_STATUSES: PaymentStatus[] = [
  ...FINAL_PAYMENT_STATUSES,
  PaymentStatus.REFUND_PENDING,
];
