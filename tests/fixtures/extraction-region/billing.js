export function quote(price, quantity) {
  if (typeof price !== 'number') throw 'price must be numeric';
  if (typeof quantity !== 'number') throw 'quantity must be numeric';
  const gross = price * quantity;
  const subtotal = gross - 5;
  return subtotal;
}

export function receipt(subtotal) {
  return String(subtotal);
}
