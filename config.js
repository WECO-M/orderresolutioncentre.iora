/* Order Resolution Centre settings. Only PUBLIC values belong here (this file is on a public website).
   mode: 'test' = local check with a made-up order, nothing saved, no sign-in;
         'firebase' = the real system.
   Never put Shopify keys, passwords or customer data in this file. */
window.ORC_CONFIG = {
  mode: 'firebase',
  firebase: {
    apiKey: 'AIzaSyDzPwBmJXaFl1Qfdd8fBVvdCY4LRfABA4M', authDomain: 'orderresolutioncentre-iora.firebaseapp.com',
    projectId: 'orderresolutioncentre-iora', appId: '1:386500532592:web:99f6f625e7f850ef9c17b5',
    messagingSenderId: '386500532592', storageBucket: 'orderresolutioncentre-iora.firebasestorage.app'
  },
  backendUrl: 'https://script.google.com/macros/s/AKfycbzu9l2JpEx5NRu-u0xlevUdyxo_gxNpd7HXjsYaJA9QZZSSc3UmhgGs4ZL7O38GhZc/exec'
};
