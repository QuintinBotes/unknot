using Microsoft.EntityFrameworkCore;

namespace Contacts;

public class ContactsContext : DbContext
{
    public DbSet<Customer> Customers { get; set; }
    public DbSet<Address> Addresses { get; set; }
}
