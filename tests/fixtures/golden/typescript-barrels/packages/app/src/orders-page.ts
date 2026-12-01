import { fetchOrder } from '@fixture/orders';
import { getOrder } from '../../orders/src/get-order';
export const ordersPage = () => [fetchOrder('a'), getOrder('b')];
