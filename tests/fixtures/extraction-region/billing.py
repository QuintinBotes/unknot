def quote(price, quantity):
    if type(price) is not int:
        raise TypeError("price must be an integer")
    if type(quantity) is not int:
        raise TypeError("quantity must be an integer")
    gross = price * quantity
    subtotal = gross - 5
    return subtotal


def receipt(subtotal):
    return str(subtotal)
