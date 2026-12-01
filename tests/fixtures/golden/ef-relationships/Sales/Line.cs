using Contacts;
using System.ComponentModel.DataAnnotations.Schema;

namespace Sales;

public class Line
{
    public int Id { get; set; }
    public int AddressKey { get; set; }
    [ForeignKey(nameof(AddressKey))]
    public Address? Delivery { get; set; }
    public Order Order { get; set; }
}
