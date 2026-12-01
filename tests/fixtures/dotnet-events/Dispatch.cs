using MediatR;
using Shop.Events;

public class Dispatch(IMediator gateway, IPublisher notifier, IAcmeBus bus, IOtherService other)
{
    public async Task Run(OrderPlaced @event, StockMoved movement)
    {
        await gateway.Publish(notification: @event);
        await gateway.Send<bool>(new RepriceOrder(1));
        await notifier.Publish<StockMoved>(movement);
        await bus.Broadcast(new PaymentFailed());
        other.Broadcast(new NotAnEvent());
        other.Publish(new NotAnEvent());
        // gateway.Publish(new CommentEvent());
        var example = "gateway.Publish(new StringEvent())";
    }
}
