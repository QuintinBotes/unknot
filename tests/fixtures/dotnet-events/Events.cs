using MediatR;
namespace Shop.Events;

public record OrderPlaced(int Id) : INotification;
public record DeclaredOnly : INotification;
public record RepriceOrder(int Id) : IRequest<bool>;
public record StockMoved(int Id);
public record CustomerJoined;
public record InvoicePosted;
public record PaymentFailed;
public record InventoryHeld;
