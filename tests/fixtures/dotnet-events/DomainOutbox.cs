using Shop.Events;

public class ReservationWriter
{
    private readonly ReservationsOutbox _reservationsOutbox;

    public bool Write(Reservation reservation, IReadOnlyList<int> ids)
    {
        _reservationsOutbox.Publish(partitionKey: reservation.Id.ToString(), eventData: [reservation.ToReservationCancelledEvent()]);
        _reservationsOutbox.Publish(reservation.Id.ToString(), ids);
        return BillingOutboxEvent.Publish(reservation.Id, [new ChargePosted(reservation.Id)]);
    }
}

public class AllowanceWriter
{
    private readonly IAllowanceCalculationOutboxComponent _allowanceCalculationOutboxComponent;

    public void Write(IClient client, Payloads payloads, string source)
    {
        _allowanceCalculationOutboxComponent.Add(client, payloads, source);
    }
}
