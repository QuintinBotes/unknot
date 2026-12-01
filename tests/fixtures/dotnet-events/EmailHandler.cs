using MediatR;
using Shop.Events;

public class EmailHandler : INotificationHandler<OrderPlaced>
{
    public Task Handle(OrderPlaced notice, CancellationToken token) => Task.CompletedTask;
}
