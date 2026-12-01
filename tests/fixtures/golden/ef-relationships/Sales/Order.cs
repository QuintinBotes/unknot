using Contacts;
using System.Collections.Generic;
using System.ComponentModel.DataAnnotations.Schema;

namespace Sales;

public class Order
{
    public int Id { get; set; }
    public int CustomerId { get; set; }
    public int LegacyCustomerId { get; set; }
    public virtual Customer Customer { get; set; }
    public ICollection<Line> Lines { get; set; }
    [NotMapped]
    public Address Preview { get; set; }
}
