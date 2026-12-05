ccflags-y += -I$(src) -include $(src)/compat.h -DCONFIG_ANDROID_BINDERFS -DCONFIG_ANDROID_BINDER_DEVICES=\"binder,hwbinder,vndbinder\"
obj-m := binder_linux.o
binder_linux-y := binder.o binder_alloc.o binderfs.o compat.o
KDIR ?= /lib/modules/$(shell uname -r)/build
all:
	$(MAKE) -C $(KDIR) M=$(CURDIR) modules
