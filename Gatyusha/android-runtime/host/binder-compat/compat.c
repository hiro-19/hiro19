// SPDX-License-Identifier: GPL-2.0-only
#include "compat.h"
typeof(__wake_up_pollfree) *vb___wake_up_pollfree;
typeof(close_fd_get_file) *vb_close_fd_get_file;
typeof(security_binder_transfer_binder) *vb_security_binder_transfer_binder;
typeof(security_binder_set_context_mgr) *vb_security_binder_set_context_mgr;
typeof(security_binder_transfer_file) *vb_security_binder_transfer_file;
typeof(put_ipc_ns) *vb_put_ipc_ns;
typeof(zap_page_range_single) *vb_zap_page_range_single;
typeof(security_binder_transaction) *vb_security_binder_transaction;
typeof(task_work_add) *vb_task_work_add;
typeof(mmput_async) *vb_mmput_async;
struct ipc_namespace *vb_init_ipc_ns;
typeof(can_nice) *vb_can_nice;
void __wake_up_pollfree(struct wait_queue_head *wq) { vb___wake_up_pollfree(wq); }
int vb_binder_compat_init(void) {
 struct kprobe kp = {.symbol_name="kallsyms_lookup_name"};
 unsigned long (*lookup)(const char *);
 int ret=register_kprobe(&kp);
 if(ret) return ret;
 lookup=(void *)kp.addr; unregister_kprobe(&kp);
 vb___wake_up_pollfree=(void *)lookup("__wake_up_pollfree"); if(!vb___wake_up_pollfree) {pr_err("gatyusha binder: missing __wake_up_pollfree\n"); return -ENOENT;}
 vb_close_fd_get_file=(void *)lookup("close_fd_get_file"); if(!vb_close_fd_get_file) {pr_err("gatyusha binder: missing close_fd_get_file\n"); return -ENOENT;}
 vb_security_binder_transfer_binder=(void *)lookup("security_binder_transfer_binder"); if(!vb_security_binder_transfer_binder) {pr_err("gatyusha binder: missing security_binder_transfer_binder\n"); return -ENOENT;}
 vb_security_binder_set_context_mgr=(void *)lookup("security_binder_set_context_mgr"); if(!vb_security_binder_set_context_mgr) {pr_err("gatyusha binder: missing security_binder_set_context_mgr\n"); return -ENOENT;}
 vb_security_binder_transfer_file=(void *)lookup("security_binder_transfer_file"); if(!vb_security_binder_transfer_file) {pr_err("gatyusha binder: missing security_binder_transfer_file\n"); return -ENOENT;}
 vb_put_ipc_ns=(void *)lookup("put_ipc_ns"); if(!vb_put_ipc_ns) {pr_err("gatyusha binder: missing put_ipc_ns\n"); return -ENOENT;}
 vb_zap_page_range_single=(void *)lookup("zap_page_range_single"); if(!vb_zap_page_range_single) {pr_err("gatyusha binder: missing zap_page_range_single\n"); return -ENOENT;}
 vb_security_binder_transaction=(void *)lookup("security_binder_transaction"); if(!vb_security_binder_transaction) {pr_err("gatyusha binder: missing security_binder_transaction\n"); return -ENOENT;}
 vb_task_work_add=(void *)lookup("task_work_add"); if(!vb_task_work_add) {pr_err("gatyusha binder: missing task_work_add\n"); return -ENOENT;}
 vb_mmput_async=(void *)lookup("mmput_async"); if(!vb_mmput_async) {pr_err("gatyusha binder: missing mmput_async\n"); return -ENOENT;}
 vb_init_ipc_ns=(void *)lookup("init_ipc_ns"); if(!vb_init_ipc_ns) {pr_err("gatyusha binder: missing init_ipc_ns\n"); return -ENOENT;}
 vb_can_nice=(void *)lookup("can_nice"); if(!vb_can_nice) return -ENOENT;
 return 0;
}
