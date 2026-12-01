using Shop.Events;

public class EventWriter
{
    public void Write(ShopContext db, StockMoved movement)
    {
        db.OutboxMessages.Add(new OutboxMessage { EventType = nameof(OrderPlaced) });
        db.Set<ShipmentOutbox>().Add(new ShipmentOutbox { EventType = typeof(StockMoved).Name });
        db.Outbox.Add(movement);
        db.Add(new InvoiceOutbox());
        db.Set<UnrelatedLog>().Add(new UnrelatedLog());
        var saved = new OutboxMessage { Type = "Shop.Events.InvoicePosted" };
        db.OutboxMessages.AddAsync(saved);
    }
}
