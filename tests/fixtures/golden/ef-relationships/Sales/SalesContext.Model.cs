using Contacts;
using Microsoft.EntityFrameworkCore;

namespace Sales;

public partial class SalesContext
{
    protected override void OnModelCreating(ModelBuilder builder)
    {
        builder.Entity<Order>(order =>
        {
            order.HasKey(o => o.Id);
            order.ToTable("sales_orders");
        });
        builder.Entity<Order>().HasOne(o => o.Customer).WithMany()
            .HasForeignKey(o => o.CustomerId);
        builder.Entity<Customer>(b => b.HasMany(c => c.Orders).WithOne()
            .HasForeignKey(o => o.LegacyCustomerId));
        builder.Entity<Order>().HasOne<Address>().WithOne().HasForeignKey<Address>("OrderId");
    }
}
