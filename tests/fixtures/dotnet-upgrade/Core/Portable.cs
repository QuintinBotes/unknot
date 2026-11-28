using System.Web;
class Portable {
  string Encode(string value) => System.Web.HttpUtility.HtmlEncode(value);
  // System.Runtime.Remoting.Channels.ChannelServices must be ignored.
  string Example() => "System.Web.HttpContext.Current";
}
