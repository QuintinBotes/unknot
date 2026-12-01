using Microsoft.EntityFrameworkCore;

namespace Sales;

public partial class SalesContext : DbContext
{
    public DbSet<Order> Orders { get; set; }
    public DbSet<Line> Lines { get; set; }
}
