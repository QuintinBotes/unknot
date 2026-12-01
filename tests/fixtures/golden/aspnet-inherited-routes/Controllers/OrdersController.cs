using Microsoft.AspNetCore.Mvc;

namespace Shop.Web;

[Route("orders/[action]")]
public sealed class OrdersController : Shop.Routing.ReadControllerBase<int>
{
    [HttpGet]
    public int Fetch() { return 1; }
}
