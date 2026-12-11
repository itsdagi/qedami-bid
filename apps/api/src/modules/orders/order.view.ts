import type { Auction, Order, Payment } from '@prisma/client';

/** Enough of the auction for the winner to know what they have won. */
export interface OrderAuctionSummary {
  id: string;
  slug: string;
  titleAm: string;
  titleEn: string;
  status: string;
}

export interface OrderDeliveryView {
  recipientName: string | null;
  recipientPhone: string | null;
  city: string | null;
  subCity: string | null;
  addressLine: string | null
  deliveryNote: string | null;
}

export interface OrderView {
  id: string;
  status: string;
  auction: OrderAuctionSummary;
  itemSantim: number;
  deliveryFeeSantim: number;
  totalSantim: number;
  dueAt: string;
  /** True once there is an address to send the prize to. */
  deliveryComplete: boolean;
  delivery: OrderDeliveryView;
  trackingNote: string | null;
  payment: { id: string; status: string; checkoutUrl: string | null } | null;
  createdAt: string;
}

type OrderRow = Order & {
  auction: Pick<Auction, 'id' | 'slug' | 'titleAm' | 'titleEn' | 'status'>;
  payment?: Pick<Payment, 'id' | 'status' | 'checkoutUrl'> | null;
};

export function toOrderView(order: OrderRow): OrderView {
  return {
    id: order.id,
    status: order.status,
    auction: {
      id: order.auction.id,
      slug: order.auction.slug,
      titleAm: order.auction.titleAm,
      titleEn: order.auction.titleEn,
      status: order.auction.status,
    },
    itemSantim: order.itemSantim,
    deliveryFeeSantim: order.deliveryFeeSantim,
    totalSantim: order.totalSantim,
    dueAt: order.dueAt.toISOString(),
    deliveryComplete: hasDelivery(order),
    delivery: {
      recipientName: order.recipientName,
      recipientPhone: order.recipientPhone,
      city: order.city,
      subCity: order.subCity,
      addressLine: order.addressLine,
      deliveryNote: order.deliveryNote,
    },
    trackingNote: order.trackingNote,
    payment: order.payment
      ? {
          id: order.payment.id,
          status: order.payment.status,
          checkoutUrl: order.payment.checkoutUrl,
        }
      : null,
    createdAt: order.createdAt.toISOString(),
  };
}

/** Every field a courier needs. A note is optional; the rest is not. */
export function hasDelivery(
  order: Pick<Order, 'recipientName' | 'recipientPhone' | 'city' | 'subCity' | 'addressLine'>,
): boolean {
  return Boolean(
    order.recipientName && order.recipientPhone && order.city && order.subCity && order.addressLine,
  );
}
