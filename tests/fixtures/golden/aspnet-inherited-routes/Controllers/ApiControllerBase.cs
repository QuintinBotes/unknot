using Microsoft.AspNetCore.Mvc;

namespace Shop.Routing;

[Route("api/v1/[controller]/[action]")]
public abstract class ApiControllerBase<T> : ControllerBase { }
