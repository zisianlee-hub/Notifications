self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(windows=>{
    const target=event.notification.data?.url||'/';
    const existing=windows.find(client=>new URL(client.url).origin===self.location.origin);
    return existing?existing.navigate(target).then(client=>client?.focus()):self.clients.openWindow(target);
  }));
});
