namespace Contacts;

public class Address
{
    public int Id { get; set; }
    public int OwnerKey { get; set; }
    public Customer Owner { get; set; }
}
