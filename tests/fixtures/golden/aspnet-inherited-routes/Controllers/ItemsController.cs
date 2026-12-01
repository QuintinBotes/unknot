using Microsoft.AspNetCore.Mvc;
using Shop.Routing;

namespace Shop.Web;

[ApiController]
public sealed class ItemsController : ReadControllerBase<int>
{
    [HttpGet("items/{id}")]
    public int Fetch(int id) { return id; }

    [HttpGet("~/status")]
    public int Status() { return 1; }
}
