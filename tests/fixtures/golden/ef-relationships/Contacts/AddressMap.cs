using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Contacts;

public class AddressMap : IEntityTypeConfiguration<Address>
{
    public void Configure(EntityTypeBuilder<Address> builder)
    {
        builder.ToTable("postal_addresses");
        builder.HasOne(a => a.Owner).WithMany().HasForeignKey(a => a.OwnerKey);
    }
}
