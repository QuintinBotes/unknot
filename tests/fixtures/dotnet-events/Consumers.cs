using Shop.Events;

public class StockConsumer : MassTransit.IConsumer<StockMoved> { }
public class CustomerHandler : NServiceBus.IHandleMessages<CustomerJoined> { }
public class InvoiceHandler : IHandle<InvoicePosted> { }
public class InventoryHandler : IEventHandler<InventoryHeld> { }
public class PaymentHandler : IDomainEventHandler<PaymentFailed> { }
public interface IAcmeHandler<T> : IDomainEventHandler<T> { }
public class AcmeHandler : Acme.IAcmeHandler<PaymentFailed> { }
