using System.Web;
using System.Web.UI;
using System.Web.Hosting;
using System.Web.SessionState;
using System.Web.Caching;
using System.Web.Configuration;
using System.EnterpriseServices;
using System.Activities;
using System.Workflow.Activities;
using System.Runtime.Remoting.Channels;
using System.Runtime.Remoting.Messaging;
using System.ServiceModel;
using System;
using System.Web.Mvc;
using System.Web.Routing;
using System.Web.Optimization;
using System.Web.Http;
class Legacy {
  object Context() => HttpContext.Current;
  Type Host() => typeof(ServiceHost);
  AppDomain Domain() => AppDomain.CreateDomain("legacy");
  object Cache() => global::System.Web.Caching.Cache.NoAbsoluteExpiration;
}
