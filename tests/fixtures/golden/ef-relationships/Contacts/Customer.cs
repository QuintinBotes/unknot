using Sales;
using System.Collections.Generic;

namespace Contacts;

public class Customer
{
    public int Id { get; set; }
    public virtual ICollection<Order> Orders { get; set; }
    public ICollection<Address> Addresses { get; set; }
}
