// SPDX-License-Identifier: GPL-2.0-only
#ifndef GATYUSHA_BINDER_COMPAT_H
#define GATYUSHA_BINDER_COMPAT_H
#include <linux/sched.h>
#include <linux/sched/mm.h>
#include <linux/file.h>
#include <linux/fdtable.h>
#include <linux/mm.h>
#include <linux/security.h>
#include <linux/ipc_namespace.h>
#include <linux/task_work.h>
#include <linux/wait.h>
#include <linux/kprobes.h>
extern typeof(__wake_up_pollfree) *vb___wake_up_pollfree;
extern typeof(close_fd_get_file) *vb_close_fd_get_file;
#define close_fd_get_file (*vb_close_fd_get_file)
extern typeof(security_binder_transfer_binder) *vb_security_binder_transfer_binder;
#define security_binder_transfer_binder (*vb_security_binder_transfer_binder)
extern typeof(security_binder_set_context_mgr) *vb_security_binder_set_context_mgr;
#define security_binder_set_context_mgr (*vb_security_binder_set_context_mgr)
extern typeof(security_binder_transfer_file) *vb_security_binder_transfer_file;
#define security_binder_transfer_file (*vb_security_binder_transfer_file)
extern typeof(put_ipc_ns) *vb_put_ipc_ns;
#define put_ipc_ns (*vb_put_ipc_ns)
extern typeof(zap_page_range_single) *vb_zap_page_range_single;
#define zap_page_range_single (*vb_zap_page_range_single)
extern typeof(security_binder_transaction) *vb_security_binder_transaction;
#define security_binder_transaction (*vb_security_binder_transaction)
extern typeof(task_work_add) *vb_task_work_add;
#define task_work_add (*vb_task_work_add)
extern typeof(mmput_async) *vb_mmput_async;
#define mmput_async (*vb_mmput_async)
extern struct ipc_namespace *vb_init_ipc_ns;
#define init_ipc_ns (*vb_init_ipc_ns)
int vb_binder_compat_init(void);
extern typeof(can_nice) *vb_can_nice;
#define can_nice (*vb_can_nice)
#endif
