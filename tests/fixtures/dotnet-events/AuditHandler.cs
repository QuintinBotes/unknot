using MediatR;
using Shop.Events;

public class AuditHandler : HandlerBase, MediatR.INotificationHandler<Shop.Events.OrderPlaced>,
    IRequestHandler<RepriceOrder, bool>
{
    public Task Handle(OrderPlaced notice, CancellationToken token) => Task.CompletedTask;
    public Task<bool> Handle(RepriceOrder request, CancellationToken token) => Task.FromResult(true);
}
